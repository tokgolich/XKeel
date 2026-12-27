//! 应用内更新（规格 20261227-desktop-auto-update）：下载、校验、安装的状态与边界。
//!
//! - 只有用户点击才会下载、安装或重启；网页只能触发无参数动作；
//! - 签名、签名绑定的版本号由官方更新组件校验；这里再核对版本与固定下载网址；
//! - 更新包只放内存，取消、失败或退出即丢弃；错误只显示本地固定文案。

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::updater::{format_semver, parse_semver, SemVer};

/// 正式包固定为官方仓库；仅本机更新演练在编译时改写，运行时无法更改
pub const DOWNLOAD_PREFIX: &str = match option_env!("XKEEL_TEST_UPDATE_PREFIX") {
    Some(p) => p,
    None => "https://github.com/tokgolich/XKeel/releases/download/",
};
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// 这么久没有收到新数据就判失败
pub const STALL_TIMEOUT: Duration = Duration::from_secs(30);
pub const MAX_PACKAGE_BYTES: u64 = 300 * 1024 * 1024;
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

pub const ERR_NETWORK: &str = "下载失败（网络不可用或超时），可以重试";
pub const ERR_UNTRUSTED: &str = "更新包未通过安全校验，已丢弃，没有安装";
pub const ERR_MANIFEST: &str = "没有找到适合这台电脑的更新包，请前往 GitHub 下载";
pub const ERR_TOO_LARGE: &str = "更新包大小异常，已停止下载";
pub const ERR_INSTALL: &str = "安装失败，仍在使用原来的版本，请前往 GitHub 下载";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Idle,
    Downloading,
    Ready,
    Installing,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Blocked {
    Translocated,
    ReadOnly,
    PackageManager,
    Dev,
}

impl Blocked {
    pub fn message(self) -> &'static str {
        match self {
            Self::Translocated => {
                "XKeel 正从系统的临时位置运行，请先在 Finder 中把它移到「应用程序」"
            }
            Self::ReadOnly => "XKeel 所在位置不可写入，请先把它移到「应用程序」等可写目录",
            Self::PackageManager => "当前安装方式不支持应用内更新，请前往 GitHub 下载",
            Self::Dev => "开发模式不支持应用内更新",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallState {
    pub phase: Phase,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub blocked: Option<Blocked>,
    pub error: Option<String>,
}

impl InstallState {
    fn idle() -> Self {
        Self {
            phase: Phase::Idle,
            downloaded: 0,
            total: None,
            blocked: None,
            error: None,
        }
    }
}

/// 能否在应用内替换自己。`read_only` 只在需要时才探测
pub fn detect_blocked(
    os: &str,
    exe: &Path,
    appimage: Option<&Path>,
    debug: bool,
    read_only: impl Fn(&Path) -> bool,
) -> Option<Blocked> {
    if debug {
        return Some(Blocked::Dev);
    }
    match os {
        "macos" => {
            if exe
                .components()
                .any(|c| c.as_os_str() == "AppTranslocation")
            {
                return Some(Blocked::Translocated);
            }
            // XKeel.app/Contents/MacOS/<exe> → 应用所在目录
            let dir = exe.ancestors().nth(4)?;
            read_only(dir).then_some(Blocked::ReadOnly)
        }
        "linux" => match appimage.filter(|p| !p.as_os_str().is_empty()) {
            None => Some(Blocked::PackageManager),
            Some(p) => read_only(p.parent()?).then_some(Blocked::ReadOnly),
        },
        _ => None,
    }
}

/// 应用所在目录能否替换文件。macOS 仅权限不足不算只读，系统会另行请求授权；Linux 没有这一步
fn is_read_only(dir: &Path) -> bool {
    probe_read_only(dir, cfg!(target_os = "macos"))
}

fn probe_read_only(dir: &Path, can_elevate: bool) -> bool {
    let probe = dir.join(format!(".xkeel-update-{}", std::process::id()));
    match std::fs::create_dir(&probe) {
        Ok(()) => {
            let _ = std::fs::remove_dir(&probe);
            false
        }
        Err(e) => match e.kind() {
            std::io::ErrorKind::ReadOnlyFilesystem => true,
            std::io::ErrorKind::PermissionDenied => !can_elevate,
            _ => false,
        },
    }
}

/// 本机对应的更新包文件名（与发布流程一致）
pub fn package_name(os: &str, arch: &str, version: SemVer) -> Option<String> {
    let suffix = match (os, arch) {
        ("macos", "aarch64") => "aarch64.app.tar.gz",
        ("macos", "x86_64") => "x64.app.tar.gz",
        ("windows", "x86_64") => "x64-setup.exe",
        ("linux", "x86_64") => "amd64.AppImage",
        _ => return None,
    };
    Some(format!("XKeel_{}_{suffix}", format_semver(version)))
}

/// 清单里的版本必须就是用户看到的那个、且高于当前版本；网址必须是该版本在官方仓库的固定地址
pub fn accept_candidate(
    announced: &str,
    url: &str,
    expected: &str,
    current: &str,
    os: &str,
    arch: &str,
) -> bool {
    let (Some(v), Some(want), Some(cur)) = (
        parse_semver(announced),
        parse_semver(expected),
        parse_semver(current),
    ) else {
        return false;
    };
    let Some(name) = package_name(os, arch, v) else {
        return false;
    };
    v == want && v > cur && url == format!("{DOWNLOAD_PREFIX}v{}/{name}", format_semver(v))
}

pub fn error_copy(e: &tauri_plugin_updater::Error) -> &'static str {
    use tauri_plugin_updater::Error as E;
    match e {
        E::Minisign(_)
        | E::Base64(_)
        | E::SignatureUtf8(_)
        | E::SignedVersionMismatch { .. }
        | E::MissingSignedVersion => ERR_UNTRUSTED,
        E::ReleaseNotFound
        | E::Serialization(_)
        | E::TargetNotFound(_)
        | E::TargetsNotFound(_)
        | E::Semver(_)
        | E::UrlParse(_)
        | E::UnsupportedArch
        | E::UnsupportedOs => ERR_MANIFEST,
        _ => ERR_NETWORK,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Progress {
    /// 距上次通知太近，不必刷新界面
    Quiet,
    Emit,
    /// 已取消，应中止下载
    Stop,
    /// 超过大小上限，已转为失败，应中止下载
    TooLarge,
}

struct Inner<P> {
    state: InstallState,
    /// 每次开始或取消都换代；旧任务的回调按代号丢弃
    run: u64,
    package: Option<P>,
    last_emit: Option<Instant>,
}

/// `P` 是已通过校验、等待安装的更新包
pub struct Installer<P> {
    inner: Mutex<Inner<P>>,
    blocked: OnceLock<Option<Blocked>>,
    confirming: AtomicBool,
}

impl<P> Default for Installer<P> {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner {
                state: InstallState::idle(),
                run: 0,
                package: None,
                last_emit: None,
            }),
            blocked: OnceLock::new(),
            confirming: AtomicBool::new(false),
        }
    }
}

impl<P> Installer<P> {
    /// 首次需要时探测一次，之后沿用
    pub fn blocked(&self) -> Option<Blocked> {
        *self.blocked.get_or_init(|| {
            let exe = std::env::current_exe().unwrap_or_default();
            let appimage = std::env::var_os("APPIMAGE").map(std::path::PathBuf::from);
            detect_blocked(
                std::env::consts::OS,
                &exe,
                appimage.as_deref(),
                cfg!(debug_assertions),
                is_read_only,
            )
        })
    }

    /// `available` 为 false 时不探测安装位置
    pub fn state(&self, available: bool) -> InstallState {
        let mut s = self.inner.lock().unwrap().state.clone();
        if available {
            s.blocked = self.blocked();
        }
        s
    }

    pub fn phase(&self) -> Phase {
        self.inner.lock().unwrap().state.phase
    }

    /// 下载、待重启或安装期间不换版本
    pub fn holds_version(&self) -> bool {
        matches!(
            self.phase(),
            Phase::Downloading | Phase::Ready | Phase::Installing
        )
    }

    /// 开始一次下载，返回代号；已有下载或已下载好时返回 None
    pub fn begin(&self) -> Option<u64> {
        let mut g = self.inner.lock().unwrap();
        if !matches!(g.state.phase, Phase::Idle | Phase::Failed) {
            return None;
        }
        g.run += 1;
        g.package = None;
        g.last_emit = None;
        g.state = InstallState {
            phase: Phase::Downloading,
            ..InstallState::idle()
        };
        Some(g.run)
    }

    pub fn is_current(&self, run: u64) -> bool {
        let g = self.inner.lock().unwrap();
        g.run == run && g.state.phase == Phase::Downloading
    }

    pub fn progress(&self, run: u64, added: u64, total: Option<u64>, now: Instant) -> Progress {
        let mut g = self.inner.lock().unwrap();
        if g.run != run || g.state.phase != Phase::Downloading {
            return Progress::Stop;
        }
        g.state.downloaded += added;
        g.state.total = total;
        if g.state.downloaded.max(total.unwrap_or(0)) > MAX_PACKAGE_BYTES {
            g.state = InstallState {
                phase: Phase::Failed,
                error: Some(ERR_TOO_LARGE.into()),
                ..InstallState::idle()
            };
            return Progress::TooLarge;
        }
        if g.last_emit
            .is_some_and(|t| now.saturating_duration_since(t) < PROGRESS_INTERVAL)
        {
            return Progress::Quiet;
        }
        g.last_emit = Some(now);
        Progress::Emit
    }

    /// 校验通过；已取消时丢弃并返回 false
    pub fn finish(&self, run: u64, package: P) -> bool {
        let mut g = self.inner.lock().unwrap();
        if g.run != run || g.state.phase != Phase::Downloading {
            return false;
        }
        g.package = Some(package);
        g.state.phase = Phase::Ready;
        true
    }

    pub fn fail(&self, run: u64, message: &str) -> bool {
        let mut g = self.inner.lock().unwrap();
        if g.run != run || g.state.phase != Phase::Downloading {
            return false;
        }
        g.state = InstallState {
            phase: Phase::Failed,
            error: Some(message.into()),
            ..InstallState::idle()
        };
        true
    }

    /// 返回被取消的代号，调用方据此只中止那一次下载
    pub fn cancel(&self) -> Option<u64> {
        let mut g = self.inner.lock().unwrap();
        if g.state.phase != Phase::Downloading {
            return None;
        }
        let cancelled = g.run;
        g.run += 1;
        g.state = InstallState::idle();
        Some(cancelled)
    }

    /// 发现了另一个新版本：上一版的失败提示不再适用
    pub fn clear_failure(&self) -> bool {
        let mut g = self.inner.lock().unwrap();
        if g.state.phase != Phase::Failed {
            return false;
        }
        g.state = InstallState::idle();
        true
    }

    /// 取出更新包并进入安装；重复点击拿不到第二次
    pub fn take_for_install(&self) -> Option<P> {
        let mut g = self.inner.lock().unwrap();
        if g.state.phase != Phase::Ready {
            return None;
        }
        let p = g.package.take()?;
        g.state.phase = Phase::Installing;
        Some(p)
    }

    /// 有 Bot 在工作时先问；取消则保持“已下载好”，同一时刻只问一次
    pub fn confirm_then_take(&self, busy: usize, ask: impl FnOnce() -> bool) -> Option<P> {
        if self.confirming.swap(true, Ordering::SeqCst) {
            return None;
        }
        let ok = busy == 0 || ask();
        self.confirming.store(false, Ordering::SeqCst);
        if ok {
            self.take_for_install()
        } else {
            None
        }
    }

    pub fn install_failed(&self) {
        let mut g = self.inner.lock().unwrap();
        g.state = InstallState {
            phase: Phase::Failed,
            error: Some(ERR_INSTALL.into()),
            ..InstallState::idle()
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = "/Applications/XKeel.app/Contents/MacOS/xkeel-desktop";

    fn blocked(os: &str, exe: &str, appimage: Option<&str>, ro: bool) -> Option<Blocked> {
        detect_blocked(os, Path::new(exe), appimage.map(Path::new), false, |_| ro)
    }

    #[test]
    fn ac5_blocks_unsupported_install_locations() {
        assert_eq!(blocked("macos", EXE, None, false), None);
        assert_eq!(blocked("macos", EXE, None, true), Some(Blocked::ReadOnly));
        assert_eq!(
            blocked(
                "macos",
                "/private/var/folders/x/T/AppTranslocation/A-B/d/XKeel.app/Contents/MacOS/xkeel-desktop",
                None,
                false
            ),
            Some(Blocked::Translocated)
        );
        assert_eq!(
            blocked("linux", "/usr/bin/xkeel-desktop", None, false),
            Some(Blocked::PackageManager)
        );
        let img = Some("/home/u/XKeel.AppImage");
        assert_eq!(blocked("linux", "/tmp/.mount/x", img, false), None);
        assert_eq!(
            blocked("linux", "/tmp/.mount/x", img, true),
            Some(Blocked::ReadOnly)
        );
        assert_eq!(
            blocked("linux", "/tmp/.mount/x", Some(""), false),
            Some(Blocked::PackageManager),
            "APPIMAGE 为空等于没有"
        );
        assert_eq!(blocked("windows", r"C:\XKeel\xkeel.exe", None, false), None);
        assert_eq!(
            detect_blocked("macos", Path::new(EXE), None, true, |_| false),
            Some(Blocked::Dev)
        );
    }

    #[test]
    fn ac5_probes_the_directory_holding_the_app_and_leaves_nothing_behind() {
        detect_blocked("macos", Path::new(EXE), None, false, |d| {
            assert_eq!(d, Path::new("/Applications"));
            false
        });
        let dir = std::env::temp_dir().join(format!("xkeel-probe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!is_read_only(&dir));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir(&dir).unwrap();
        assert!(!is_read_only(&dir), "目录不存在不等于只读");
    }

    #[cfg(unix)]
    #[test]
    fn ac5_unwritable_directory_blocks_only_where_the_system_cannot_ask_for_permission() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("xkeel-noperm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        // root 不受权限位限制，无法用这种方式验证
        let enforced = std::fs::create_dir(dir.join("x")).is_err();
        let (linux, macos) = (probe_read_only(&dir, false), probe_read_only(&dir, true));
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        if enforced {
            assert!(linux);
            assert!(!macos);
        }
    }

    #[test]
    fn ac3_declining_keeps_the_package_and_only_one_prompt_is_open() {
        let i = Installer::<&str>::default();
        let run = i.begin().unwrap();
        i.finish(run, "pkg");
        let second = std::cell::Cell::new(false);
        let r = i.confirm_then_take(2, || {
            assert_eq!(
                i.confirm_then_take(2, || {
                    second.set(true);
                    true
                }),
                None
            );
            false
        });
        assert_eq!(r, None);
        assert!(!second.get(), "确认框打开时不再弹第二个");
        assert_eq!(i.phase(), Phase::Ready, "取消后什么都不变");
        assert_eq!(i.confirm_then_take(1, || true), Some("pkg"));
        let run = {
            i.install_failed();
            i.begin().unwrap()
        };
        i.finish(run, "idle");
        assert_eq!(
            i.confirm_then_take(0, || panic!("没有 Bot 在工作时不该问")),
            Some("idle")
        );
    }

    #[test]
    fn a_newer_release_clears_only_a_stale_failure() {
        let i = Installer::<&str>::default();
        let run = i.begin().unwrap();
        assert!(!i.clear_failure());
        i.fail(run, ERR_NETWORK);
        assert!(i.clear_failure());
        assert_eq!(i.state(false), InstallState::idle());
    }

    #[test]
    fn ac4_accepts_only_the_announced_newer_version_from_the_fixed_url() {
        let url = format!("{DOWNLOAD_PREFIX}v0.5.0/XKeel_0.5.0_aarch64.app.tar.gz");
        let ok = |ver: &str, url: &str, want: &str, cur: &str| {
            accept_candidate(ver, url, want, cur, "macos", "aarch64")
        };
        assert!(ok("0.5.0", &url, "0.5.0", "0.4.0"));
        assert!(!ok("0.5.0", &url, "0.6.0", "0.4.0"), "与检查到的版本不同");
        assert!(!ok("0.5.0", &url, "0.5.0", "0.5.0"), "不高于当前版本");
        assert!(!ok("0.5.0", &url, "0.5.0", "0.6.0"), "不允许降级");
        assert!(!ok("0.5.0-rc.1", &url, "0.5.0", "0.4.0"));
        for bad in [
            "https://evil.example/XKeel_0.5.0_aarch64.app.tar.gz".to_owned(),
            format!("{DOWNLOAD_PREFIX}v0.4.0/XKeel_0.5.0_aarch64.app.tar.gz"),
            format!("{DOWNLOAD_PREFIX}v0.5.0/XKeel_0.5.0_x64.app.tar.gz"),
            format!("{url}?x=1"),
        ] {
            assert!(!ok("0.5.0", &bad, "0.5.0", "0.4.0"), "应拒绝：{bad}");
        }
        assert!(!accept_candidate(
            "0.5.0", &url, "0.5.0", "0.4.0", "linux", "aarch64"
        ));
    }

    #[test]
    fn ac4_signature_problems_are_reported_as_untrusted() {
        use tauri_plugin_updater::Error as E;
        assert_eq!(error_copy(&E::MissingSignedVersion), ERR_UNTRUSTED);
        assert_eq!(
            error_copy(&E::SignedVersionMismatch {
                signed: "0.1.0".into(),
                announced: "9.0.0".into()
            }),
            ERR_UNTRUSTED
        );
        assert_eq!(error_copy(&E::ReleaseNotFound), ERR_MANIFEST);
        assert_eq!(error_copy(&E::Network("x".into())), ERR_NETWORK);
    }

    #[test]
    fn ac1_download_progress_is_throttled_and_ends_ready() {
        let i = Installer::<&str>::default();
        let t = Instant::now();
        let run = i.begin().unwrap();
        assert_eq!(i.begin(), None, "重复点击无效");
        assert_eq!(i.progress(run, 10, Some(100), t), Progress::Emit);
        assert_eq!(i.progress(run, 10, Some(100), t), Progress::Quiet);
        assert_eq!(
            i.progress(run, 30, Some(100), t + PROGRESS_INTERVAL),
            Progress::Emit
        );
        let s = i.state(false);
        assert_eq!((s.downloaded, s.total), (50, Some(100)));
        assert!(i.holds_version());
        assert!(i.finish(run, "pkg"));
        assert_eq!(i.phase(), Phase::Ready);
        assert_eq!(i.begin(), None, "已下载好不再重复下载");
        assert_eq!(i.cancel(), None, "下载完成后没有可取消的下载");
    }

    #[test]
    fn ac1_cancel_discards_late_results_and_allows_retry() {
        let i = Installer::<&str>::default();
        let old = i.begin().unwrap();
        assert_eq!(i.cancel(), Some(old), "只中止被取消的那一次");
        assert_eq!(i.state(false), InstallState::idle());
        assert_eq!(i.progress(old, 1, None, Instant::now()), Progress::Stop);
        assert!(!i.finish(old, "late"));
        assert!(!i.fail(old, "late"));
        assert_eq!(i.take_for_install(), None);
        let new = i.begin().unwrap();
        assert_ne!(old, new);
        assert!(!i.finish(old, "late"), "旧下载不能冒充新下载");
        assert!(i.finish(new, "pkg"));
    }

    #[test]
    fn ac1_failure_and_oversize_can_be_retried() {
        let i = Installer::<&str>::default();
        let run = i.begin().unwrap();
        assert!(i.fail(run, ERR_NETWORK));
        assert_eq!(i.state(false).error.as_deref(), Some(ERR_NETWORK));
        assert!(!i.holds_version());
        let run = i.begin().unwrap();
        assert_eq!(i.state(false).error, None);
        let huge = Some(MAX_PACKAGE_BYTES + 1);
        assert_eq!(i.progress(run, 1, huge, Instant::now()), Progress::TooLarge);
        assert_eq!(i.state(false).error.as_deref(), Some(ERR_TOO_LARGE));
        assert!(!i.finish(run, "pkg"));
        assert!(i.begin().is_some());
    }

    #[test]
    fn ac6_install_takes_the_package_once_and_failure_is_reported() {
        let i = Installer::<&str>::default();
        assert_eq!(i.take_for_install(), None, "没有下载好的包不能安装");
        let run = i.begin().unwrap();
        i.finish(run, "pkg");
        assert_eq!(i.take_for_install(), Some("pkg"));
        assert_eq!(i.take_for_install(), None);
        assert_eq!(i.phase(), Phase::Installing);
        i.install_failed();
        let s = i.state(false);
        assert_eq!(
            (s.phase, s.error.as_deref()),
            (Phase::Failed, Some(ERR_INSTALL))
        );
        assert!(i.begin().is_some(), "失败后可以重试");
    }

    #[test]
    fn state_matches_the_web_contract() {
        let mut s = InstallState::idle();
        s.blocked = Some(Blocked::PackageManager);
        assert_eq!(
            serde_json::to_value(s).unwrap(),
            serde_json::json!({
                "phase": "idle", "downloaded": 0, "total": null,
                "blocked": "package_manager", "error": null
            })
        );
    }
}
