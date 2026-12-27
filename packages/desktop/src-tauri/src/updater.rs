//! 桌面端轻量更新检查器（方案 A，零新增依赖）：
//!
//! - 仅以参数数组调用系统 `curl`（macOS `/usr/bin/curl`、Linux `/usr/bin/curl` 回退 `curl`、
//!   Windows `%SystemRoot%\System32\curl.exe` 并附 `CREATE_NO_WINDOW`）向 GitHub Releases API 发起只读 HTTPS GET；
//! - 支持 `ETag` / `If-None-Match` 条件请求与 304 缓存复用、多段 HTTP 响应头解析（3xx/代理）与 256KB 上限防护；
//! - 严格 SemVer 数值三元组比较，忽略 draft / prerelease / 非法 tag / 不含匹配本机 `(os, arch)` 安装包资产的 Release；
//! - `html_url` 严格匹配固定仓库前缀 `https://github.com/tokgolich/XKeel/releases/tag/v{maj}.{min}.{pat}`，
//!   绝不向托盘、通知或前端透传远端自由文本。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub const GITHUB_REPO: &str = "tokgolich/XKeel";
pub const LATEST_RELEASE_API: &str = "https://api.github.com/repos/tokgolich/XKeel/releases/latest";
pub const RELEASE_TAG_PREFIX: &str = "https://github.com/tokgolich/XKeel/releases/tag/";

/// 编译期目标操作系统（`macos` / `linux` / `windows`）与 CPU 架构（`aarch64` / `x86_64`）
pub const CURRENT_OS: &str = std::env::consts::OS;
pub const CURRENT_ARCH: &str = std::env::consts::ARCH;

pub const INITIAL_DELAY: Duration = Duration::from_secs(15);
pub const POLL_INTERVAL: Duration = Duration::from_secs(6 * 3600);
pub const MANUAL_COOLDOWN: Duration = Duration::from_secs(30);

pub const CURL_CONNECT_TIMEOUT_SECS: u64 = 8;
pub const CURL_MAX_TIME_SECS: u64 = 15;
pub const MAX_BODY_BYTES: usize = 262_144;
const MAX_HEADER_BYTES: usize = 32_768;
const MAX_STDOUT_BYTES: usize = MAX_HEADER_BYTES + MAX_BODY_BYTES;
const MAX_ETAG_BYTES: usize = 256;

pub const ERR_NETWORK: &str = "检查更新失败（网络不可用或超时）";
pub const ERR_RATE_LIMITED: &str = "GitHub 请求频率受限，请稍后再试";
pub const ERR_TOO_LARGE: &str = "检查更新失败（响应内容超出大小限制）";
pub const ERR_REMOTE_UNAVAILABLE: &str = "检查更新失败（远端服务暂不可用）";
pub const ERR_BAD_RESPONSE: &str = "检查更新失败（远端返回格式异常）";
pub const ERR_URL_REJECTED: &str = "检查更新失败（发布页地址未通过安全校验）";

pub type SemVer = (u64, u64, u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStatus {
    Idle,
    Checking,
    UpToDate,
    Available,
    Error,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub status: UpdateStatus,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_url: Option<String>,
    pub published_date: Option<String>,
    pub checked_at: Option<String>,
    pub error: Option<String>,
}

impl UpdateState {
    pub fn initial(current_version: &str, disabled: bool) -> Self {
        Self {
            status: if disabled {
                UpdateStatus::Disabled
            } else {
                UpdateStatus::Idle
            },
            current_version: current_version.to_owned(),
            latest_version: None,
            release_url: None,
            published_date: None,
            checked_at: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseInfo {
    pub version: String,
    pub release_url: String,
    pub published_date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReleaseCheckOutcome {
    UpToDate,
    Available(ReleaseInfo),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckTrigger {
    Auto,
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub etag: Option<String>,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FetchResult {
    Response(HttpResponse),
    TooLarge,
    NetworkError(String),
    ParseError(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckReport {
    pub state: UpdateState,
    pub fetched: bool,
    pub changed: bool,
    pub log_line: Option<String>,
}

#[derive(Deserialize)]
struct GithubRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Deserialize)]
struct GithubAsset {
    #[serde(default)]
    name: String,
}

/// 检查环境变量值是否表示急停禁用（不区分大小写：off / 0 / false）
pub fn is_env_disabled_value(val: Option<&str>) -> bool {
    val.map(|v| {
        matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "off" | "0" | "false"
        )
    })
    .unwrap_or(false)
}

pub fn is_env_disabled() -> bool {
    let val = std::env::var("XKEEL_UPDATE_CHECK").ok();
    is_env_disabled_value(val.as_deref())
}

/// 是否启动后台自动定时检查：仅在配置开启、未被环境变量急停且非 debug 构建时启用
pub fn should_auto_check(check_updates: bool, env_disabled: bool, debug_assertions: bool) -> bool {
    check_updates && !env_disabled && !debug_assertions
}

/// 严格解析 `^v?(\d+)\.(\d+)\.(\d+)$` 数值三元组（不接受预发布后缀、构建元数据、空格或前导垃圾）
pub fn parse_semver(raw: &str) -> Option<SemVer> {
    let s = raw.strip_prefix('v').unwrap_or(raw);
    let mut parts = s.split('.');
    let major = parse_semver_part(parts.next()?)?;
    let minor = parse_semver_part(parts.next()?)?;
    let patch = parse_semver_part(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn parse_semver_part(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if part.len() > 1 && part.starts_with('0') {
        return None;
    }
    part.parse::<u64>().ok()
}

pub fn format_semver(ver: SemVer) -> String {
    format!("{}.{}.{}", ver.0, ver.1, ver.2)
}

pub fn canonical_release_url(ver: SemVer) -> String {
    format!("{RELEASE_TAG_PREFIX}v{}.{}.{}", ver.0, ver.1, ver.2)
}

/// 仅接受与固定仓库官方 Release 标签页完全匹配的 URL
pub fn validate_release_url(url: &str, ver: SemVer) -> Option<String> {
    let expected = canonical_release_url(ver);
    if url == expected {
        Some(expected)
    } else {
        None
    }
}

/// 仅提取并校验合法 ISO 日期前缀 `YYYY-MM-DD`（绝不透传任意远端文本）
pub fn parse_published_date(raw: Option<&str>) -> Option<String> {
    let s = raw?;
    if s.len() < 10 || !s.is_ascii() {
        return None;
    }
    let prefix = &s[..10];
    let rest = &s[10..];
    if !rest.is_empty() && !rest.starts_with('T') && !rest.starts_with(' ') {
        return None;
    }
    let bytes = prefix.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: u32 = prefix[0..4].parse().ok()?;
    let month: u32 = prefix[5..7].parse().ok()?;
    let day: u32 = prefix[8..10].parse().ok()?;
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
            if leap {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if day < 1 || day > max_day {
        return None;
    }
    Some(prefix.to_owned())
}

/// 校验 Release 资产文件名是否严格匹配指定 `(os, arch)` 目标，拒绝路径分隔符、控制字符与空前缀。
pub fn is_asset_for_target(name: &str, os: &str, arch: &str) -> bool {
    if name.contains(['/', '\\', '\0']) || name.chars().any(char::is_control) {
        return false;
    }
    let allowed_suffixes: &[&str] = match (os, arch) {
        ("macos", "aarch64") => &["_aarch64.dmg"],
        ("macos", "x86_64") => &["_x64.dmg"],
        ("linux", "x86_64") => &["_amd64.AppImage", "_amd64.deb"],
        ("linux", "aarch64") => &["_aarch64.AppImage", "_arm64.deb"],
        ("windows", "x86_64") => &["_x64-setup.exe", "_x64_en-US.msi", "_x64.msi"],
        _ => return false,
    };
    allowed_suffixes.iter().any(|suffix| {
        name.strip_suffix(suffix)
            .is_some_and(|prefix| !prefix.trim().is_empty())
    })
}

/// 解析 GitHub `/releases/latest` JSON（可注入 `(os, arch)` 目标）：
/// 过滤 draft / prerelease / 非法 tag / 无匹配目标平台资产，按数值三元组比较，并严格校验 `html_url` 白名单。
pub fn parse_latest_release_for_target(
    current: SemVer,
    json_body: &str,
    os: &str,
    arch: &str,
) -> Result<ReleaseCheckOutcome, &'static str> {
    let release: GithubRelease = serde_json::from_str(json_body).map_err(|_| ERR_BAD_RESPONSE)?;
    if release.draft || release.prerelease {
        return Ok(ReleaseCheckOutcome::UpToDate);
    }
    let Some(remote_ver) = parse_semver(&release.tag_name) else {
        return Ok(ReleaseCheckOutcome::UpToDate);
    };
    if remote_ver <= current {
        return Ok(ReleaseCheckOutcome::UpToDate);
    }
    if !release
        .assets
        .iter()
        .any(|a| is_asset_for_target(&a.name, os, arch))
    {
        return Ok(ReleaseCheckOutcome::UpToDate);
    }
    let Some(url) = validate_release_url(&release.html_url, remote_ver) else {
        return Err(ERR_URL_REJECTED);
    };
    Ok(ReleaseCheckOutcome::Available(ReleaseInfo {
        version: format_semver(remote_ver),
        release_url: url,
        published_date: parse_published_date(release.published_at.as_deref()),
    }))
}

/// 解析 GitHub `/releases/latest` JSON（按编译期当前 `(CURRENT_OS, CURRENT_ARCH)` 精确匹配资产）。
pub fn parse_latest_release(
    current: SemVer,
    json_body: &str,
) -> Result<ReleaseCheckOutcome, &'static str> {
    parse_latest_release_for_target(current, json_body, CURRENT_OS, CURRENT_ARCH)
}

fn sanitize_header_value(raw: &str, max_len: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max_len {
        return None;
    }
    if trimmed
        .bytes()
        .any(|b| b == b'\r' || b == b'\n' || b == 0 || b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// 构造跨平台系统 `curl` 参数数组（绝不经 Shell，强制仅 HTTPS、重定向仅 HTTPS、超时与体积上限）
pub fn build_curl_args(current_version: &str, etag: Option<&str>) -> Vec<String> {
    let safe_ver = sanitize_header_value(current_version, 64).unwrap_or_else(|| "0.0.0".into());
    let mut args = vec![
        "--silent".to_owned(),
        "--show-error".to_owned(),
        "--location".to_owned(),
        "--dump-header".to_owned(),
        "-".to_owned(),
        "--proto".to_owned(),
        "=https".to_owned(),
        "--proto-redir".to_owned(),
        "=https".to_owned(),
        "--max-redirs".to_owned(),
        "3".to_owned(),
        "--connect-timeout".to_owned(),
        CURL_CONNECT_TIMEOUT_SECS.to_string(),
        "--max-time".to_owned(),
        CURL_MAX_TIME_SECS.to_string(),
        "--max-filesize".to_owned(),
        MAX_BODY_BYTES.to_string(),
        "--header".to_owned(),
        format!("User-Agent: XKeel-Desktop/{safe_ver}"),
        "--header".to_owned(),
        "Accept: application/vnd.github+json".to_owned(),
        "--header".to_owned(),
        "X-GitHub-Api-Version: 2022-11-28".to_owned(),
    ];
    if let Some(tag) = etag.and_then(|e| sanitize_header_value(e, MAX_ETAG_BYTES)) {
        args.push("--header".to_owned());
        args.push(format!("If-None-Match: {tag}"));
    }
    args.push("--".to_owned());
    args.push(LATEST_RELEASE_API.to_owned());
    args
}

/// 查找一段 HTTP 响应头的结束位置（返回 `(header_end, body_start)`，兼容 `\r\n\r\n` 与 `\n\n`）
fn find_header_end(buf: &[u8]) -> Option<(usize, usize)> {
    let mut i = 0;
    while i < buf.len() {
        if i + 4 <= buf.len() && &buf[i..i + 4] == b"\r\n\r\n" {
            return Some((i, i + 4));
        }
        if i + 2 <= buf.len() && &buf[i..i + 2] == b"\n\n" {
            return Some((i, i + 2));
        }
        i += 1;
    }
    None
}

fn parse_status_line(line: &str) -> Option<(u16, bool)> {
    let mut parts = line.split_whitespace();
    let proto = parts.next()?;
    if !proto.starts_with("HTTP/") {
        return None;
    }
    let code: u16 = parts.next()?.parse().ok()?;
    let reason: String = parts.collect::<Vec<_>>().join(" ");
    let is_proxy_tunnel = code == 200
        && reason
            .to_ascii_lowercase()
            .contains("connection established");
    Some((code, is_proxy_tunnel))
}

fn starts_with_http_status_line(buf: &[u8]) -> bool {
    if !buf.starts_with(b"HTTP/") {
        return false;
    }
    let first_line_end = buf
        .iter()
        .position(|&b| b == b'\r' || b == b'\n')
        .unwrap_or(buf.len());
    std::str::from_utf8(&buf[..first_line_end])
        .ok()
        .and_then(parse_status_line)
        .is_some()
}

/// 解析 `curl --dump-header -` 输出：
/// 正确处理 1xx、3xx 重定向及 HTTPS 代理 `200 Connection Established` 产生的多段响应头，
/// 取最后一段响应头的状态码与 `ETag`，以及紧随其后的 body，并校验 256KB body 上限。
pub fn parse_curl_dump(raw: &[u8]) -> Result<HttpResponse, &'static str> {
    let mut rest = raw;
    let mut header_blocks = 0usize;

    let (status, final_etag) = loop {
        header_blocks += 1;
        if header_blocks > 8 {
            return Err(ERR_BAD_RESPONSE);
        }
        let Some((head_end, next_start)) = find_header_end(rest) else {
            return Err(ERR_BAD_RESPONSE);
        };
        let head_str = std::str::from_utf8(&rest[..head_end]).map_err(|_| ERR_BAD_RESPONSE)?;
        let mut lines = head_str.lines();
        let status_line = lines.next().ok_or(ERR_BAD_RESPONSE)?;
        let (code, is_proxy_tunnel) = parse_status_line(status_line).ok_or(ERR_BAD_RESPONSE)?;

        let mut etag = None;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("etag") {
                    etag = sanitize_header_value(v, MAX_ETAG_BYTES);
                }
            }
        }

        rest = &rest[next_start..];

        let expect_more =
            (100..200).contains(&code) || (300..400).contains(&code) || is_proxy_tunnel;
        if expect_more && starts_with_http_status_line(rest) {
            continue;
        }
        break (code, etag);
    };

    if rest.len() > MAX_BODY_BYTES {
        return Err(ERR_TOO_LARGE);
    }

    let body = if rest.is_empty() {
        String::new()
    } else {
        String::from_utf8(rest.to_vec()).map_err(|_| ERR_BAD_RESPONSE)?
    };

    Ok(HttpResponse {
        status,
        etag: final_etag,
        body,
    })
}

/// 按平台解析系统 `curl` 可执行路径（纯函数便于单元测试）：
/// - macOS：固定 `/usr/bin/curl`
/// - Linux：优先 `/usr/bin/curl`，缺失时回退 `curl`
/// - Windows：`%SystemRoot%\System32\curl.exe`（默认 `C:\Windows\System32\curl.exe`）
pub fn resolve_curl_path_for(
    os: &str,
    system_root: Option<&str>,
    usr_bin_curl_exists: bool,
) -> PathBuf {
    match os {
        "macos" => PathBuf::from("/usr/bin/curl"),
        "linux" => {
            if usr_bin_curl_exists {
                PathBuf::from("/usr/bin/curl")
            } else {
                PathBuf::from("curl")
            }
        }
        "windows" => {
            let root = system_root
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("C:\\Windows")
                .trim_end_matches(['\\', '/']);
            PathBuf::from(format!("{root}\\System32\\curl.exe"))
        }
        _ => PathBuf::from("curl"),
    }
}

pub fn resolve_curl_path() -> PathBuf {
    let sys_root = std::env::var("SystemRoot").ok();
    let usr_bin_exists = Path::new("/usr/bin/curl").is_file();
    resolve_curl_path_for(CURRENT_OS, sys_root.as_deref(), usr_bin_exists)
}

/// 通过系统 `curl` 请求最新 GitHub Release；在 Rust 侧额外强制读取字节上限防止分块超长响应
pub fn fetch_latest_via_curl(current_version: &str, etag: Option<&str>) -> FetchResult {
    let args = build_curl_args(current_version, etag);
    let curl_bin = resolve_curl_path();
    let mut cmd = Command::new(&curl_bin);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return FetchResult::NetworkError(format!("无法启动 curl：{e}")),
    };

    let mut raw = Vec::new();
    let mut too_large = false;
    if let Some(stdout) = child.stdout.take() {
        let mut limited = stdout.take((MAX_STDOUT_BYTES + 1) as u64);
        if let Err(e) = limited.read_to_end(&mut raw) {
            let _ = child.kill();
            let _ = child.wait();
            return FetchResult::NetworkError(format!("读取响应失败：{e}"));
        }
        if raw.len() > MAX_STDOUT_BYTES {
            too_large = true;
            let _ = child.kill();
        }
    }

    let status = match child.wait() {
        Ok(st) => st,
        Err(e) => return FetchResult::NetworkError(format!("等待 curl 退出失败：{e}")),
    };

    if too_large {
        return FetchResult::TooLarge;
    }

    if !status.success() {
        return match status.code() {
            Some(63) => FetchResult::TooLarge,
            Some(28) => FetchResult::NetworkError("请求超时（curl exit 28）".into()),
            Some(code) => FetchResult::NetworkError(format!("请求失败（curl exit {code}）")),
            None => FetchResult::NetworkError("请求被中断".into()),
        };
    }

    match parse_curl_dump(&raw) {
        Ok(resp) => FetchResult::Response(resp),
        Err(ERR_TOO_LARGE) => FetchResult::TooLarge,
        Err(e) => FetchResult::ParseError(e.to_owned()),
    }
}

/// 将 Unix 秒数格式化为 UTC RFC3339（零外部依赖）
pub fn format_utc_rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

pub fn now_utc_rfc3339() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc_rfc3339(secs)
}

/// 托盘菜单版本状态项：无新版时禁用显示 `当前版本 vX.Y.Z`，有新版时启用显示 `发现新版本 vA.B.C — 查看更新`
pub fn tray_status_label(state: &UpdateState) -> (String, bool) {
    if state.status == UpdateStatus::Available {
        if let Some(ver) = state.latest_version.as_deref().and_then(parse_semver) {
            return (
                format!("发现新版本 v{} — 查看更新", format_semver(ver)),
                true,
            );
        }
    }
    let cur = state.current_version.trim_start_matches('v');
    (format!("当前版本 v{cur}"), false)
}

/// 托盘菜单「检查更新」项文案与可点击状态
pub fn tray_check_label(in_flight: bool, state: &UpdateState) -> (String, bool) {
    if state.status == UpdateStatus::Disabled {
        return ("检查更新（已禁用）".into(), false);
    }
    if in_flight || state.status == UpdateStatus::Checking {
        return ("正在检查更新…".into(), false);
    }
    ("检查更新".into(), true)
}

/// 系统通知固定中文模板（仅拼入经 SemVer 校验的纯数字三元组，绝不透传远端自由文本）
pub fn update_notification_copy(version: &str) -> Option<(String, String)> {
    let ver = parse_semver(version)?;
    let clean_ver = format_semver(ver);
    Some((
        "发现 XKeel 新版本".into(),
        format!("新版本 v{clean_ver} 已发布，点此查看更新。"),
    ))
}

struct ManagerInner {
    state: UpdateState,
    current_semver: Option<SemVer>,
    etag: Option<String>,
    last_checked: Option<Instant>,
    in_flight: bool,
    notified_version: Option<String>,
    env_disabled: bool,
}

pub struct UpdateManager {
    inner: Mutex<ManagerInner>,
}

impl Default for UpdateManager {
    fn default() -> Self {
        Self::new(env!("CARGO_PKG_VERSION"), false)
    }
}

enum BeginDecision {
    Proceed {
        current_version: String,
        etag: Option<String>,
        prev_state: UpdateState,
    },
    Skip {
        state: UpdateState,
        log_line: Option<String>,
    },
}

struct InFlightReset<'a>(&'a UpdateManager);

impl Drop for InFlightReset<'_> {
    fn drop(&mut self) {
        if let Ok(mut g) = self.0.inner.lock() {
            g.in_flight = false;
        }
    }
}

impl UpdateManager {
    pub fn new(current_version: &str, env_disabled: bool) -> Self {
        Self {
            inner: Mutex::new(ManagerInner {
                state: UpdateState::initial(current_version, env_disabled),
                current_semver: parse_semver(current_version),
                etag: None,
                last_checked: None,
                in_flight: false,
                notified_version: None,
                env_disabled,
            }),
        }
    }

    pub fn state(&self) -> UpdateState {
        self.inner.lock().unwrap().state.clone()
    }

    pub fn in_flight(&self) -> bool {
        self.inner.lock().unwrap().in_flight
    }

    /// 仅当当前处于 `available` 且 `releaseUrl` 再次通过白名单校验时返回官方链接
    pub fn verified_release_url(&self) -> Result<String, String> {
        let g = self.inner.lock().unwrap();
        if g.state.status != UpdateStatus::Available {
            return Err("当前没有可下载的新版本".into());
        }
        let ver = g
            .state
            .latest_version
            .as_deref()
            .and_then(parse_semver)
            .ok_or_else(|| "新版本号未通过校验".to_owned())?;
        let url = g
            .state
            .release_url
            .as_deref()
            .ok_or_else(|| "缺少发布页地址".to_owned())?;
        validate_release_url(url, ver).ok_or_else(|| "发布页地址未通过安全校验".to_owned())
    }

    /// 同一新版本在本次运行周期内最多通知 1 次；返回 true 表示允许发送并已登记
    pub fn claim_notification(&self, version: &str) -> bool {
        let Some(ver) = parse_semver(version) else {
            return false;
        };
        let clean = format_semver(ver);
        let mut g = self.inner.lock().unwrap();
        if g.notified_version.as_deref() == Some(clean.as_str()) {
            return false;
        }
        g.notified_version = Some(clean);
        true
    }

    /// 生产入口：使用跨平台系统 `curl` 执行更新检查
    pub fn check_now<F>(&self, trigger: CheckTrigger, on_start: F) -> CheckReport
    where
        F: FnMut(),
    {
        self.check_with_fetcher(
            trigger,
            Instant::now(),
            now_utc_rfc3339,
            on_start,
            fetch_latest_via_curl,
        )
    }

    /// 可测试核心入口：支持注入时钟与 fetcher，完整覆盖单飞、30 秒冷却与错误保留语义
    pub fn check_with_fetcher<C, S, F>(
        &self,
        trigger: CheckTrigger,
        now: Instant,
        now_utc: C,
        mut on_start: S,
        fetcher: F,
    ) -> CheckReport
    where
        C: FnOnce() -> String,
        S: FnMut(),
        F: FnOnce(&str, Option<&str>) -> FetchResult,
    {
        let decision = {
            let mut g = self.inner.lock().unwrap();
            if g.env_disabled {
                g.state.status = UpdateStatus::Disabled;
                BeginDecision::Skip {
                    state: g.state.clone(),
                    log_line: None,
                }
            } else if g.in_flight {
                BeginDecision::Skip {
                    state: g.state.clone(),
                    log_line: None,
                }
            } else if trigger == CheckTrigger::Manual
                && g.last_checked
                    .is_some_and(|t| now.saturating_duration_since(t) < MANUAL_COOLDOWN)
            {
                BeginDecision::Skip {
                    state: g.state.clone(),
                    log_line: Some("手动检查更新命中 30 秒冷却，复用缓存状态".into()),
                }
            } else {
                let prev_state = g.state.clone();
                g.in_flight = true;
                if prev_state.status != UpdateStatus::Available {
                    g.state.status = UpdateStatus::Checking;
                    g.state.error = None;
                }
                BeginDecision::Proceed {
                    current_version: g.state.current_version.clone(),
                    etag: g.etag.clone(),
                    prev_state,
                }
            }
        };

        let (current_version, etag, prev_state) = match decision {
            BeginDecision::Skip { state, log_line } => {
                return CheckReport {
                    state,
                    fetched: false,
                    changed: false,
                    log_line,
                };
            }
            BeginDecision::Proceed {
                current_version,
                etag,
                prev_state,
            } => (current_version, etag, prev_state),
        };

        let _guard = InFlightReset(self);
        on_start();

        let fetch_result = fetcher(&current_version, etag.as_deref());
        let checked_at = now_utc();

        let mut g = self.inner.lock().unwrap();
        g.in_flight = false;
        g.last_checked = Some(now);

        let current_semver = g.current_semver.unwrap_or((0, 0, 0));
        let log_line: Option<String>;

        match fetch_result {
            FetchResult::Response(resp) => match resp.status {
                200 => match parse_latest_release(current_semver, &resp.body) {
                    Ok(ReleaseCheckOutcome::Available(info)) => {
                        if resp.etag.is_some() {
                            g.etag = resp.etag;
                        }
                        log_line = Some(format!("发现新版本 v{}", info.version));
                        g.state = UpdateState {
                            status: UpdateStatus::Available,
                            current_version: prev_state.current_version.clone(),
                            latest_version: Some(info.version),
                            release_url: Some(info.release_url),
                            published_date: info.published_date,
                            checked_at: Some(checked_at),
                            error: None,
                        };
                    }
                    Ok(ReleaseCheckOutcome::UpToDate) => {
                        if resp.etag.is_some() {
                            g.etag = resp.etag;
                        }
                        log_line = Some(format!(
                            "更新检查完成：当前已是最新版本 v{}",
                            prev_state.current_version
                        ));
                        g.state = UpdateState {
                            status: UpdateStatus::UpToDate,
                            current_version: prev_state.current_version.clone(),
                            latest_version: None,
                            release_url: None,
                            published_date: None,
                            checked_at: Some(checked_at),
                            error: None,
                        };
                    }
                    Err(msg) => {
                        log_line = Some(format!("更新检查响应未通过校验：{msg}"));
                        apply_error(&mut g.state, &prev_state, trigger, checked_at, msg);
                    }
                },
                304 => {
                    if resp.etag.is_some() {
                        g.etag = resp.etag;
                    }
                    let next_status = if prev_state.status == UpdateStatus::Available {
                        UpdateStatus::Available
                    } else {
                        UpdateStatus::UpToDate
                    };
                    log_line = Some("更新检查命中 ETag 304，沿用缓存结果".into());
                    g.state = UpdateState {
                        status: next_status,
                        checked_at: Some(checked_at),
                        error: None,
                        ..prev_state.clone()
                    };
                }
                404 => {
                    g.etag = None;
                    log_line = Some(format!(
                        "仓库 {GITHUB_REPO} 暂无正式 Release（HTTP 404），视为已是最新"
                    ));
                    g.state = UpdateState {
                        status: UpdateStatus::UpToDate,
                        current_version: prev_state.current_version.clone(),
                        latest_version: None,
                        release_url: None,
                        published_date: None,
                        checked_at: Some(checked_at),
                        error: None,
                    };
                }
                403 | 429 => {
                    log_line = Some(format!("更新检查触发限流（HTTP {}）", resp.status));
                    apply_error(
                        &mut g.state,
                        &prev_state,
                        trigger,
                        checked_at,
                        ERR_RATE_LIMITED,
                    );
                }
                other => {
                    log_line = Some(format!("更新检查失败（HTTP {other}）"));
                    apply_error(
                        &mut g.state,
                        &prev_state,
                        trigger,
                        checked_at,
                        ERR_REMOTE_UNAVAILABLE,
                    );
                }
            },
            FetchResult::TooLarge => {
                log_line = Some("更新检查失败：响应超过 256KB 上限，已中止".into());
                apply_error(
                    &mut g.state,
                    &prev_state,
                    trigger,
                    checked_at,
                    ERR_TOO_LARGE,
                );
            }
            FetchResult::NetworkError(detail) => {
                log_line = Some(format!("更新检查网络异常：{detail}"));
                apply_error(&mut g.state, &prev_state, trigger, checked_at, ERR_NETWORK);
            }
            FetchResult::ParseError(detail) => {
                log_line = Some(format!("更新检查响应解析失败：{detail}"));
                apply_error(
                    &mut g.state,
                    &prev_state,
                    trigger,
                    checked_at,
                    ERR_BAD_RESPONSE,
                );
            }
        }

        let changed = g.state != prev_state;
        CheckReport {
            state: g.state.clone(),
            fetched: true,
            changed,
            log_line,
        }
    }
}

/// 失败降级：若此前已是 `available`，后台自动轮询绝不覆盖（保持原状态不变）；
/// 手动检查同样保留 `available` 版本入口不丢失。
fn apply_error(
    target: &mut UpdateState,
    prev: &UpdateState,
    trigger: CheckTrigger,
    checked_at: String,
    err_msg: &'static str,
) {
    if prev.status == UpdateStatus::Available {
        *target = prev.clone();
        if trigger == CheckTrigger::Manual {
            target.error = Some(err_msg.to_owned());
        }
        return;
    }
    *target = UpdateState {
        status: UpdateStatus::Error,
        current_version: prev.current_version.clone(),
        latest_version: None,
        release_url: None,
        published_date: None,
        checked_at: Some(checked_at),
        error: Some(err_msg.to_owned()),
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn release_json(
        tag: &str,
        draft: bool,
        prerelease: bool,
        html_url: &str,
        published_at: &str,
        assets: &[&str],
    ) -> String {
        let assets_json: Vec<serde_json::Value> = assets
            .iter()
            .map(|n| serde_json::json!({ "name": n }))
            .collect();
        serde_json::json!({
            "tag_name": tag,
            "name": "Evil <script>alert(1)</script>\r\n\u{0007}Title",
            "body": "## 自由文本\njavascript:alert(1)",
            "draft": draft,
            "prerelease": prerelease,
            "html_url": html_url,
            "published_at": published_at,
            "assets": assets_json,
        })
        .to_string()
    }

    #[test]
    fn ac2_semver_parsing_and_numeric_comparison() {
        assert_eq!(parse_semver("0.1.0"), Some((0, 1, 0)));
        assert_eq!(parse_semver("v0.10.0"), Some((0, 10, 0)));
        assert_eq!(parse_semver("v12.34.56"), Some((12, 34, 56)));
        assert!(parse_semver("v0.10.0").unwrap() > parse_semver("v0.2.0").unwrap());

        for bad in [
            "",
            "v",
            "0.2",
            "0.2.0.1",
            "v0.2.0-beta.1",
            "0.2.0-rc1",
            "0.2.0+build",
            "V0.2.0",
            "vv0.2.0",
            " 0.2.0",
            "0.2.0 ",
            "foo0.2.0",
            "v01.2.3",
            "v+1.2.3",
        ] {
            assert_eq!(parse_semver(bad), None, "应拒绝非法版本：{bad}");
        }
    }

    fn current_target_asset(version: &str) -> String {
        match (CURRENT_OS, CURRENT_ARCH) {
            ("macos", "aarch64") => format!("XKeel_{version}_aarch64.dmg"),
            ("macos", "x86_64") => format!("XKeel_{version}_x64.dmg"),
            ("linux", "x86_64") => format!("XKeel_{version}_amd64.AppImage"),
            ("linux", "aarch64") => format!("XKeel_{version}_aarch64.AppImage"),
            ("windows", "x86_64") => format!("XKeel_{version}_x64-setup.exe"),
            _ => format!("XKeel_{version}_aarch64.dmg"),
        }
    }

    #[test]
    fn ac2_filters_draft_prerelease_invalid_tag_missing_asset_and_older() {
        let cur = (0, 2, 0);
        let asset_0_10 = current_target_asset("0.10.0");
        let asset_0_2 = current_target_asset("0.2.0");
        let asset_0_3 = current_target_asset("0.3.0");

        // 合法新版本（0.10.0 > 0.2.0）
        let newer = release_json(
            "v0.10.0",
            false,
            false,
            "https://github.com/tokgolich/XKeel/releases/tag/v0.10.0",
            "2026-12-21T14:00:00Z",
            &[asset_0_10.as_str(), "SHA256SUMS"],
        );
        assert_eq!(
            parse_latest_release(cur, &newer),
            Ok(ReleaseCheckOutcome::Available(ReleaseInfo {
                version: "0.10.0".into(),
                release_url: "https://github.com/tokgolich/XKeel/releases/tag/v0.10.0".into(),
                published_date: Some("2026-12-21".into()),
            }))
        );

        // 同版本与更低版本均判为已是最新
        for ver in ["v0.2.0", "v0.1.9"] {
            let body = release_json(
                ver,
                false,
                false,
                &format!("https://github.com/tokgolich/XKeel/releases/tag/{ver}"),
                "2026-12-21T00:00:00Z",
                &[asset_0_2.as_str()],
            );
            assert_eq!(
                parse_latest_release(cur, &body),
                Ok(ReleaseCheckOutcome::UpToDate)
            );
        }

        // draft 忽略
        let draft = release_json(
            "v0.3.0",
            true,
            false,
            "https://github.com/tokgolich/XKeel/releases/tag/v0.3.0",
            "2026-12-21T00:00:00Z",
            &[asset_0_3.as_str()],
        );
        assert_eq!(
            parse_latest_release(cur, &draft),
            Ok(ReleaseCheckOutcome::UpToDate)
        );

        // prerelease 忽略
        let pre = release_json(
            "v0.3.0",
            false,
            true,
            "https://github.com/tokgolich/XKeel/releases/tag/v0.3.0",
            "2026-12-21T00:00:00Z",
            &[asset_0_3.as_str()],
        );
        assert_eq!(
            parse_latest_release(cur, &pre),
            Ok(ReleaseCheckOutcome::UpToDate)
        );

        // 非法 tag（如预发布后缀）忽略
        let bad_tag = release_json(
            "v0.3.0-rc.1",
            false,
            false,
            "https://github.com/tokgolich/XKeel/releases/tag/v0.3.0-rc.1",
            "2026-12-21T00:00:00Z",
            &[asset_0_3.as_str()],
        );
        assert_eq!(
            parse_latest_release(cur, &bad_tag),
            Ok(ReleaseCheckOutcome::UpToDate)
        );

        // assets 不含匹配本机目标的安装包则忽略
        let no_target_asset = release_json(
            "v0.3.0",
            false,
            false,
            "https://github.com/tokgolich/XKeel/releases/tag/v0.3.0",
            "2026-12-21T00:00:00Z",
            &["SHA256SUMS", "source.tar.gz"],
        );
        assert_eq!(
            parse_latest_release(cur, &no_target_asset),
            Ok(ReleaseCheckOutcome::UpToDate)
        );
    }

    #[test]
    fn ac9_update_assets_do_not_affect_release_detection() {
        // v0.4.0 起的完整资产清单；v0.3.x 用的是同一段解析逻辑
        let assets = [
            "SHA256SUMS",
            "XKeel_0.4.0_aarch64.app.tar.gz",
            "XKeel_0.4.0_aarch64.dmg",
            "XKeel_0.4.0_amd64.AppImage",
            "XKeel_0.4.0_amd64.deb",
            "XKeel_0.4.0_x64-setup.exe",
            "XKeel_0.4.0_x64.app.tar.gz",
            "XKeel_0.4.0_x64.dmg",
            "latest.json",
        ];
        let url = "https://github.com/tokgolich/XKeel/releases/tag/v0.4.0";
        let at = "2026-12-27T00:00:00Z";
        let only_updates = ["latest.json", assets[1], assets[6]];
        for (os, arch) in [
            ("macos", "aarch64"),
            ("macos", "x86_64"),
            ("linux", "x86_64"),
            ("windows", "x86_64"),
        ] {
            let body = release_json("v0.4.0", false, false, url, at, &assets);
            assert!(
                matches!(
                    parse_latest_release_for_target((0, 3, 1), &body, os, arch),
                    Ok(ReleaseCheckOutcome::Available(_))
                ),
                "({os}, {arch}) 应发现 v0.4.0"
            );
            let body = release_json("v0.4.0", false, false, url, at, &only_updates);
            assert_eq!(
                parse_latest_release_for_target((0, 3, 1), &body, os, arch),
                Ok(ReleaseCheckOutcome::UpToDate),
                "({os}, {arch}) 只有更新包、没有安装包时不提示"
            );
        }
    }

    #[test]
    fn ac8_asset_matching_covers_all_five_targets_and_blocks_cross_platform_false_positives() {
        let cases: &[(&str, &str, &[&str], &[&str])] = &[
            (
                "macos",
                "aarch64",
                &["XKeel_0.2.0_aarch64.dmg"],
                &[
                    "XKeel_0.2.0_x64.dmg",
                    "XKeel_0.2.0_universal.dmg",
                    "XKeel_0.2.0_amd64.AppImage",
                    "XKeel_0.2.0_x64-setup.exe",
                    "_aarch64.dmg",
                    "   _aarch64.dmg",
                    "../XKeel_0.2.0_aarch64.dmg",
                    "dir\\XKeel_0.2.0_aarch64.dmg",
                    "XKeel_0.2.0_aarch64.dmg\0",
                    "XKeel\n_0.2.0_aarch64.dmg",
                ],
            ),
            (
                "macos",
                "x86_64",
                &["XKeel_0.2.0_x64.dmg"],
                &[
                    "XKeel_0.2.0_aarch64.dmg",
                    "XKeel_0.2.0_x64-setup.exe",
                    "_x64.dmg",
                    "sub/XKeel_0.2.0_x64.dmg",
                ],
            ),
            (
                "linux",
                "x86_64",
                &["XKeel_0.2.0_amd64.AppImage", "XKeel_0.2.0_amd64.deb"],
                &[
                    "XKeel_0.2.0_aarch64.AppImage",
                    "XKeel_0.2.0_arm64.deb",
                    "XKeel_0.2.0_x64.dmg",
                    "XKeel_0.2.0_x64-setup.exe",
                    "_amd64.AppImage",
                    "_amd64.deb",
                    "a/b_amd64.deb",
                ],
            ),
            (
                "linux",
                "aarch64",
                &["XKeel_0.2.0_aarch64.AppImage", "XKeel_0.2.0_arm64.deb"],
                &[
                    "XKeel_0.2.0_amd64.AppImage",
                    "XKeel_0.2.0_amd64.deb",
                    "XKeel_0.2.0_aarch64.dmg",
                    "_aarch64.AppImage",
                    "_arm64.deb",
                    "a\\b_arm64.deb",
                ],
            ),
            (
                "windows",
                "x86_64",
                &[
                    "XKeel_0.2.0_x64-setup.exe",
                    "XKeel_0.2.0_x64_en-US.msi",
                    "XKeel_0.2.0_x64.msi",
                ],
                &[
                    "XKeel_0.2.0_x64.dmg",
                    "XKeel_0.2.0_amd64.deb",
                    "XKeel_0.2.0_arm64-setup.exe",
                    "_x64-setup.exe",
                    "_x64_en-US.msi",
                    "_x64.msi",
                    "C:\\XKeel_0.2.0_x64-setup.exe",
                    "XKeel\r_0.2.0_x64.msi",
                ],
            ),
        ];

        for &(os, arch, positives, negatives) in cases {
            for &good in positives {
                assert!(
                    is_asset_for_target(good, os, arch),
                    "({os}, {arch}) 应匹配合法资产：{good}"
                );
                let body = release_json(
                    "v0.2.0",
                    false,
                    false,
                    "https://github.com/tokgolich/XKeel/releases/tag/v0.2.0",
                    "2026-12-22T00:00:00Z",
                    &[good, "SHA256SUMS"],
                );
                assert_eq!(
                    parse_latest_release_for_target((0, 1, 1), &body, os, arch),
                    Ok(ReleaseCheckOutcome::Available(ReleaseInfo {
                        version: "0.2.0".into(),
                        release_url: "https://github.com/tokgolich/XKeel/releases/tag/v0.2.0"
                            .into(),
                        published_date: Some("2026-12-22".into()),
                    })),
                    "({os}, {arch}) 含资产 {good} 应返回 Available"
                );
            }
            for &bad in negatives {
                assert!(
                    !is_asset_for_target(bad, os, arch),
                    "({os}, {arch}) 应拒绝非目标或恶意资产：{bad:?}"
                );
            }
            let only_negatives = release_json(
                "v0.2.0",
                false,
                false,
                "https://github.com/tokgolich/XKeel/releases/tag/v0.2.0",
                "2026-12-22T00:00:00Z",
                negatives,
            );
            assert_eq!(
                parse_latest_release_for_target((0, 1, 1), &only_negatives, os, arch),
                Ok(ReleaseCheckOutcome::UpToDate),
                "({os}, {arch}) 仅含其他平台或非法资产时不得误报 Available"
            );
        }

        // 未支持的平台/架构一律不匹配
        assert!(!is_asset_for_target(
            "XKeel_0.2.0_x64-setup.exe",
            "windows",
            "aarch64"
        ));
        assert!(!is_asset_for_target(
            "XKeel_0.2.0_amd64.deb",
            "freebsd",
            "x86_64"
        ));
    }

    #[test]
    fn ac8_resolves_curl_path_per_platform() {
        assert_eq!(
            resolve_curl_path_for("macos", None, false),
            PathBuf::from("/usr/bin/curl")
        );
        assert_eq!(
            resolve_curl_path_for("linux", None, true),
            PathBuf::from("/usr/bin/curl")
        );
        assert_eq!(
            resolve_curl_path_for("linux", None, false),
            PathBuf::from("curl")
        );
        assert_eq!(
            resolve_curl_path_for("windows", Some("C:\\Windows"), false),
            PathBuf::from("C:\\Windows\\System32\\curl.exe")
        );
        assert_eq!(
            resolve_curl_path_for("windows", Some("D:\\WinSys\\"), false),
            PathBuf::from("D:\\WinSys\\System32\\curl.exe")
        );
        assert_eq!(
            resolve_curl_path_for("windows", None, false),
            PathBuf::from("C:\\Windows\\System32\\curl.exe")
        );
        assert_eq!(
            resolve_curl_path_for("windows", Some("   "), false),
            PathBuf::from("C:\\Windows\\System32\\curl.exe")
        );
    }

    #[test]
    fn ac3_rejects_tampered_urls_and_isolates_remote_text() {
        let cur = (0, 1, 0);
        let asset_0_2 = current_target_asset("0.2.0");
        for evil_url in [
            "https://evil.example/tokgolich/XKeel/releases/tag/v0.2.0",
            "https://github.com/evil/XKeel/releases/tag/v0.2.0",
            "https://github.com/tokgolich/XKeel/releases/tag/v0.2.0?redirect=evil",
            "https://github.com/tokgolich/XKeel/releases/tag/v0.2.0#evil",
            "http://github.com/tokgolich/XKeel/releases/tag/v0.2.0",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://github.com/tokgolich/XKeel/releases/tag/v0.3.0",
        ] {
            let body = release_json(
                "v0.2.0",
                false,
                false,
                evil_url,
                "2026-12-21T14:00:00Z",
                &[asset_0_2.as_str()],
            );
            assert_eq!(
                parse_latest_release(cur, &body),
                Err(ERR_URL_REJECTED),
                "必须拒收篡改 URL：{evil_url}"
            );
        }

        // publishedDate 校验：只接受合法 YYYY-MM-DD，拒收垃圾/注入文本
        assert_eq!(
            parse_published_date(Some("2026-12-21T14:00:00Z")),
            Some("2026-12-21".into())
        );
        assert_eq!(
            parse_published_date(Some("2024-02-29")),
            Some("2024-02-29".into())
        );
        for bad_date in [
            "2025-02-29T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-12-21<script>",
            "not-a-date",
            "<img src=x>",
        ] {
            assert_eq!(parse_published_date(Some(bad_date)), None, "{bad_date}");
        }

        // 通知文案绝不包含任何远端自由文本
        let (title, body) = update_notification_copy("0.2.0").unwrap();
        assert_eq!(title, "发现 XKeel 新版本");
        assert_eq!(body, "新版本 v0.2.0 已发布，点此查看更新。");
        assert_eq!(update_notification_copy("0.2.0<script>"), None);
    }

    #[test]
    fn ac4_curl_args_enforce_https_limits_headers_and_etag() {
        let args = build_curl_args("0.1.0", Some("W/\"abc123\""));
        for required in [
            "--silent",
            "--show-error",
            "--location",
            "--dump-header",
            "-",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--max-redirs",
            "3",
            "--connect-timeout",
            "8",
            "--max-time",
            "15",
            "--max-filesize",
            "262144",
            "User-Agent: XKeel-Desktop/0.1.0",
            "Accept: application/vnd.github+json",
            "X-GitHub-Api-Version: 2022-11-28",
            "If-None-Match: W/\"abc123\"",
            LATEST_RELEASE_API,
        ] {
            assert!(
                args.iter().any(|a| a == required),
                "缺少 curl 参数：{required}"
            );
        }

        // 含换行的恶意 ETag 不得注入到请求头
        let injected = build_curl_args("0.1.0", Some("\"ok\"\r\nAuthorization: Bearer secret"));
        assert!(!injected.iter().any(|a| a.starts_with("If-None-Match:")));
    }

    #[test]
    fn ac4_parses_single_and_multi_block_http_headers_and_enforces_256kb_cap() {
        // 1. 代理 CONNECT + 301 重定向 + 最终 HTTP/2 200
        let multi = concat!(
            "HTTP/1.1 200 Connection Established\r\n",
            "Proxy-Agent: local\r\n",
            "\r\n",
            "HTTP/1.1 301 Moved Permanently\r\n",
            "ETag: \"stale-redirect-etag\"\r\n",
            "Location: https://api.github.com/repos/tokgolich/XKeel/releases/latest\r\n",
            "\r\n",
            "HTTP/2 200 \r\n",
            "etag: W/\"final-etag\"\r\n",
            "content-type: application/json\r\n",
            "\r\n",
            "{\"tag_name\":\"v0.2.0\"}"
        );
        let parsed = parse_curl_dump(multi.as_bytes()).unwrap();
        assert_eq!(parsed.status, 200);
        assert_eq!(parsed.etag.as_deref(), Some("W/\"final-etag\""));
        assert_eq!(parsed.body, "{\"tag_name\":\"v0.2.0\"}");

        // 2. 302 重定向到 304 Not Modified（无 body，且最终未带 ETag 不误沿用旧段）
        let redir_304 = concat!(
            "HTTP/1.1 302 Found\r\n",
            "ETag: \"redirect-etag\"\r\n",
            "Location: https://api.github.com/next\r\n",
            "\r\n",
            "HTTP/2 304\r\n",
            "cache-control: max-age=60\r\n",
            "\r\n"
        );
        let parsed_304 = parse_curl_dump(redir_304.as_bytes()).unwrap();
        assert_eq!(parsed_304.status, 304);
        assert_eq!(parsed_304.etag, None);
        assert!(parsed_304.body.is_empty());

        // 3. 超过 256KB 的 body 被 Rust 侧拦截
        let mut oversized = b"HTTP/2 200\r\nContent-Type: application/json\r\n\r\n".to_vec();
        oversized.extend(std::iter::repeat_n(b'a', MAX_BODY_BYTES + 1));
        assert_eq!(parse_curl_dump(&oversized), Err(ERR_TOO_LARGE));
    }

    #[test]
    fn ac4_state_machine_handles_200_304_404_403_429_errors_and_preserves_available() {
        let mgr = UpdateManager::new("0.1.0", false);
        let t0 = Instant::now();

        // 1. 404（暂无正式 Release）视为 up_to_date
        let r404 = mgr.check_with_fetcher(
            CheckTrigger::Auto,
            t0,
            || "2026-12-21T10:00:00Z".into(),
            || {},
            |_, etag| {
                assert_eq!(etag, None);
                FetchResult::Response(HttpResponse {
                    status: 404,
                    etag: None,
                    body: String::new(),
                })
            },
        );
        assert_eq!(r404.state.status, UpdateStatus::UpToDate);
        assert_eq!(r404.state.error, None);

        // 2. 200 发现新版本 v0.2.0，保存 ETag
        let t1 = t0 + Duration::from_secs(60);
        let asset_0_2 = current_target_asset("0.2.0");
        let r200 = mgr.check_with_fetcher(
            CheckTrigger::Auto,
            t1,
            || "2026-12-21T10:01:00Z".into(),
            || {},
            |_, _| {
                FetchResult::Response(HttpResponse {
                    status: 200,
                    etag: Some("\"v2-etag\"".into()),
                    body: release_json(
                        "v0.2.0",
                        false,
                        false,
                        "https://github.com/tokgolich/XKeel/releases/tag/v0.2.0",
                        "2026-12-21T09:30:00Z",
                        &[asset_0_2.as_str()],
                    ),
                })
            },
        );
        assert_eq!(r200.state.status, UpdateStatus::Available);
        assert_eq!(r200.state.latest_version.as_deref(), Some("0.2.0"));
        assert_eq!(
            mgr.verified_release_url().unwrap(),
            "https://github.com/tokgolich/XKeel/releases/tag/v0.2.0"
        );

        // 3. 304 附带缓存 ETag，保持 available 并刷新 checkedAt
        let t2 = t1 + Duration::from_secs(60);
        let r304 = mgr.check_with_fetcher(
            CheckTrigger::Auto,
            t2,
            || "2026-12-21T10:02:00Z".into(),
            || {},
            |_, etag| {
                assert_eq!(etag, Some("\"v2-etag\""));
                FetchResult::Response(HttpResponse {
                    status: 304,
                    etag: None,
                    body: String::new(),
                })
            },
        );
        assert_eq!(r304.state.status, UpdateStatus::Available);
        assert_eq!(r304.state.latest_version.as_deref(), Some("0.2.0"));
        assert_eq!(
            r304.state.checked_at.as_deref(),
            Some("2026-12-21T10:02:00Z")
        );

        // 4. 后台轮询遇到 403 / 429 / 断网 / 超大响应 / 坏 JSON 均绝不覆盖已有 available
        for (idx, res) in [
            FetchResult::Response(HttpResponse {
                status: 403,
                etag: None,
                body: String::new(),
            }),
            FetchResult::Response(HttpResponse {
                status: 429,
                etag: None,
                body: String::new(),
            }),
            FetchResult::NetworkError("offline".into()),
            FetchResult::TooLarge,
            FetchResult::Response(HttpResponse {
                status: 200,
                etag: None,
                body: "{broken".into(),
            }),
        ]
        .into_iter()
        .enumerate()
        {
            let r = mgr.check_with_fetcher(
                CheckTrigger::Auto,
                t2 + Duration::from_secs(60 * (idx as u64 + 1)),
                || "2026-12-21T11:00:00Z".into(),
                || {},
                |_, _| res,
            );
            assert_eq!(
                r.state.status,
                UpdateStatus::Available,
                "后台轮询失败 #{idx} 不得覆盖已确认的 available 状态"
            );
            assert_eq!(r.state.latest_version.as_deref(), Some("0.2.0"));
            assert_eq!(r.state.error, None);
        }

        // 5. 无已有 available 时遇到 429 与断网应给出脱敏本地短句错误
        let fresh = UpdateManager::new("0.1.0", false);
        let r_rate = fresh.check_with_fetcher(
            CheckTrigger::Manual,
            t0,
            || "2026-12-21T12:00:00Z".into(),
            || {},
            |_, _| {
                FetchResult::Response(HttpResponse {
                    status: 429,
                    etag: None,
                    body: String::new(),
                })
            },
        );
        assert_eq!(r_rate.state.status, UpdateStatus::Error);
        assert_eq!(r_rate.state.error.as_deref(), Some(ERR_RATE_LIMITED));
        assert!(fresh.verified_release_url().is_err());
    }

    #[test]
    fn ac4_manual_cooldown_and_single_flight_prevent_duplicate_requests() {
        let mgr = Arc::new(UpdateManager::new("0.1.0", false));
        let t0 = Instant::now();
        let mut calls = 0usize;

        let r1 = mgr.check_with_fetcher(
            CheckTrigger::Manual,
            t0,
            || "2026-12-21T12:00:00Z".into(),
            || {},
            |_, _| {
                calls += 1;
                FetchResult::Response(HttpResponse {
                    status: 404,
                    etag: None,
                    body: String::new(),
                })
            },
        );
        assert!(r1.fetched);
        assert_eq!(calls, 1);

        // 10 秒内再次手动触发：命中 30 秒冷却，复用缓存不发请求
        let r2 = mgr.check_with_fetcher(
            CheckTrigger::Manual,
            t0 + Duration::from_secs(10),
            || "2026-12-21T12:00:10Z".into(),
            || {},
            |_, _| {
                calls += 1;
                FetchResult::NetworkError("不应触发".into())
            },
        );
        assert!(!r2.fetched);
        assert_eq!(calls, 1);
        assert_eq!(r2.state.status, UpdateStatus::UpToDate);

        // 31 秒后手动触发：解除冷却
        let r3 = mgr.check_with_fetcher(
            CheckTrigger::Manual,
            t0 + Duration::from_secs(31),
            || "2026-12-21T12:00:31Z".into(),
            || {},
            |_, _| {
                calls += 1;
                FetchResult::Response(HttpResponse {
                    status: 404,
                    etag: None,
                    body: String::new(),
                })
            },
        );
        assert!(r3.fetched);
        assert_eq!(calls, 2);

        // 单飞并发保护：正在请求时另一线程并发检查直接跳过
        let enter = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let mgr_bg = mgr.clone();
        let enter_bg = enter.clone();
        let release_bg = release.clone();
        let handle = std::thread::spawn(move || {
            mgr_bg.check_with_fetcher(
                CheckTrigger::Auto,
                t0 + Duration::from_secs(100),
                || "2026-12-21T12:01:40Z".into(),
                || {},
                |_, _| {
                    enter_bg.wait();
                    release_bg.wait();
                    FetchResult::Response(HttpResponse {
                        status: 404,
                        etag: None,
                        body: String::new(),
                    })
                },
            )
        });

        enter.wait();
        assert!(mgr.in_flight());
        let skipped = mgr.check_with_fetcher(
            CheckTrigger::Manual,
            t0 + Duration::from_secs(101),
            || "2026-12-21T12:01:41Z".into(),
            || {},
            |_, _| panic!("单飞锁生效期间不应并发发起请求"),
        );
        assert!(!skipped.fetched);
        assert_eq!(skipped.state.status, UpdateStatus::Checking);
        release.wait();
        let done = handle.join().unwrap();
        assert!(done.fetched);
        assert!(!mgr.in_flight());
    }

    #[test]
    fn ac5_env_disable_and_auto_check_gate() {
        for v in ["off", "OFF", "0", "false", " False "] {
            assert!(is_env_disabled_value(Some(v)), "{v} 应禁用更新检查");
        }
        for v in [None, Some(""), Some("on"), Some("1"), Some("true")] {
            assert!(!is_env_disabled_value(v), "{v:?} 不应禁用");
        }
        assert!(should_auto_check(true, false, false));
        assert!(!should_auto_check(false, false, false));
        assert!(!should_auto_check(true, true, false));
        assert!(!should_auto_check(true, false, true));

        let mgr = UpdateManager::new("0.1.0", true);
        assert_eq!(mgr.state().status, UpdateStatus::Disabled);
        let r = mgr.check_with_fetcher(
            CheckTrigger::Manual,
            Instant::now(),
            || "2026-12-21T12:00:00Z".into(),
            || panic!("禁用时不触发检查"),
            |_, _| panic!("禁用时不发起网络请求"),
        );
        assert!(!r.fetched);
        assert_eq!(r.state.status, UpdateStatus::Disabled);
    }

    #[test]
    fn ac6_tray_labels_and_notification_dedupe() {
        let mut st = UpdateState::initial("0.1.0", false);
        assert_eq!(tray_status_label(&st), ("当前版本 v0.1.0".into(), false));
        assert_eq!(tray_check_label(false, &st), ("检查更新".into(), true));
        assert_eq!(tray_check_label(true, &st), ("正在检查更新…".into(), false));

        st.status = UpdateStatus::Available;
        st.latest_version = Some("0.2.0".into());
        assert_eq!(
            tray_status_label(&st),
            ("发现新版本 v0.2.0 — 查看更新".into(), true)
        );

        let disabled = UpdateState::initial("0.1.0", true);
        assert_eq!(
            tray_check_label(false, &disabled),
            ("检查更新（已禁用）".into(), false)
        );

        let mgr = UpdateManager::new("0.1.0", false);
        assert!(mgr.claim_notification("0.2.0"));
        assert!(!mgr.claim_notification("0.2.0"), "同一新版本只通知 1 次");
        assert!(!mgr.claim_notification("v0.2.0"), "带 v 前缀同版本也去重");
        assert!(
            mgr.claim_notification("0.3.0"),
            "更高新版本允许再次通知 1 次"
        );
        assert!(!mgr.claim_notification("bad<script>"));
    }

    #[test]
    fn formats_utc_rfc3339_accurately() {
        assert_eq!(format_utc_rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc_rfc3339(1_709_251_199), "2024-02-29T23:59:59Z");
        assert_eq!(format_utc_rfc3339(1_797_861_600), "2026-12-21T14:00:00Z");
    }
}
