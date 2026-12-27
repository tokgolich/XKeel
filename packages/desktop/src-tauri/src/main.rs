//! XKeel 桌面壳（Phase 3，设计见 docs/20261203-Phase3-Tauri桌面壳设计.md）。
//!
//! - 窗口直接加载本机 Daemon 的同源地址（D1），Cookie / CSP / Origin 防线不变；
//! - Daemon 以宿主模式作为子进程拉起，登录链接经私有 stdout 交给窗口（D2）；
//! - 关窗口 = 隐藏，Daemon 继续干活；菜单栏「退出」才停（D7）。
//!
//! 远程源（Daemon 页面）只拿到拖动窗口的两个内置权限 + HostBridge 的受控命令（3b + 更新）；
//! 角标、更新检查与通知由壳自己执行（§8），不向网页开放外网或任意跳转权限。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod daemon;
mod env;
mod http;
mod logs;
mod platform;
mod protocol;
mod runtime;
mod settings;
mod updater;
mod updater_install;
mod watcher;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::ipc::CapabilityBuilder;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
#[cfg(target_os = "macos")]
use tauri::TitleBarStyle;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent, Wry};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::UpdaterExt;

use daemon::{Daemon, Event, Launch};
use protocol::{valid_login_url, valid_ready, HostMsg, Ready};
use settings::Settings;
use updater_install::{Installer, Phase, Progress};

const READY_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);
/// 意外退出后的自动重启上限：10 分钟内最多 2 次，防崩溃循环
const RESTART_WINDOW: Duration = Duration::from_secs(600);
const MAX_AUTO_RESTARTS: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
enum NotifyTarget {
    Task(String),
    Update,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum NotifyAction {
    Task(String),
    Inbox,
    UpdatePage,
}

fn resolve_notify_action(target: Option<&NotifyTarget>) -> NotifyAction {
    match target {
        Some(NotifyTarget::Update) => NotifyAction::UpdatePage,
        Some(NotifyTarget::Task(id)) if bridge::valid_task_id(id) => NotifyAction::Task(id.clone()),
        _ => NotifyAction::Inbox,
    }
}

/// 已通过签名校验、等用户点重启的更新包
struct ReadyPackage {
    update: tauri_plugin_updater::Update,
    bytes: Vec<u8>,
}

/// 网页看到的更新状态：检查结果 + 应用内安装进度
#[derive(serde::Serialize)]
struct HostUpdateState {
    #[serde(flatten)]
    check: updater::UpdateState,
    install: updater_install::InstallState,
}

#[derive(Default)]
struct Shared {
    settings: Settings,
    daemon: Mutex<Option<Arc<Daemon>>>,
    ready: Mutex<Option<Ready>>,
    /// 每次拉起 +1；旧进程的事件按代号丢弃（重启时不误判为崩溃）
    generation: AtomicU64,
    /// 本代收到 XKEEL_FATAL：不自动重启
    fatal: Mutex<Option<String>>,
    restarts: Mutex<Vec<Instant>>,
    quitting: AtomicBool,
    log_dir: PathBuf,
    last_log: Mutex<Option<PathBuf>>,
    /// 当前这一代 Daemon 的日志（壳自己的诊断也写进去，前缀 [host]）
    log: Mutex<Option<logs::DaemonLog>>,
    /// 菜单栏「收件箱（N）」
    inbox_item: Mutex<Option<MenuItem<Wry>>>,
    /// 轻量更新状态管理
    update: Arc<updater::UpdateManager>,
    /// 应用内下载与安装
    install: Installer<ReadyPackage>,
    /// 进行中的下载及其代号；中止时核对代号，不误伤随后重新开始的下载
    download: Mutex<Option<(u64, tauri::async_runtime::JoinHandle<()>)>>,
    /// 菜单栏版本 / 发现新版本项
    update_status_item: Mutex<Option<MenuItem<Wry>>>,
    /// 菜单栏「检查更新」项
    update_check_item: Mutex<Option<MenuItem<Wry>>>,
    /// 通知编号 → 目标（任务或更新页）
    notify_targets: Mutex<HashMap<i32, NotifyTarget>>,
    notify_seq: AtomicI32,
}

/// 只在 Daemon 同源页面上：标记 data-host / data-platform（CSS 按平台决定留白），并定义 HostBridge（设计 §7）。
/// spike 实测注入不受页面 CSP 限制；真正的防线是能力白名单 + Rust 侧参数校验，包装层只是方便调用。
fn init_script_for(port: u16, ide: Option<&str>, plat: &str, arch: &str) -> String {
    let ide = ide.and_then(bridge::ide).map(|(_, label)| label);
    let ide_json = serde_json::to_string(&ide).unwrap_or_else(|_| "null".into());
    let version =
        serde_json::to_string(env!("CARGO_PKG_VERSION")).unwrap_or_else(|_| "\"\"".into());
    let platform_json = serde_json::to_string(plat).unwrap_or_else(|_| "\"macos\"".into());
    let arch_json = serde_json::to_string(arch).unwrap_or_else(|_| "\"x64\"".into());
    format!(
        r#"(()=>{{try{{
if(location.protocol!=='http:'||location.hostname!=='127.0.0.1'||location.port!=='{port}')return;
const mark=()=>{{const el=document.documentElement;if(el){{el.dataset.host='desktop';el.dataset.platform={platform_json};}}return !!el;}};
if(!mark())document.addEventListener('DOMContentLoaded',mark,{{once:true}});
const inv=(cmd,args)=>window.__TAURI_INTERNALS__.invoke(cmd,args);
Object.defineProperty(window,'__XKEEL_HOST__',{{value:Object.freeze({{
kind:'desktop',version:{version},platform:{platform_json},arch:{arch_json},ide:{ide_json},
revealTask:(taskId)=>inv('reveal_task',{{taskId:String(taskId)}}),
openTaskInIde:(taskId)=>inv('open_task_in_ide',{{taskId:String(taskId)}}),
openExternal:(url)=>inv('open_external',{{url:String(url)}}),
getUpdateState:()=>inv('get_update_state'),
checkForUpdates:()=>inv('check_for_updates'),
openUpdatePage:()=>inv('open_update_page'),
startUpdateDownload:()=>inv('start_update_download'),
cancelUpdateDownload:()=>inv('cancel_update_download'),
installUpdateAndRestart:()=>inv('install_update_and_restart'),
pickDirectory:()=>inv('pick_directory')
}}),writable:false,configurable:false}});
}}catch(e){{}}}})();"#
    )
}

fn init_script(port: u16, ide: Option<&str>) -> String {
    init_script_for(
        port,
        ide,
        platform::CURRENT_PLATFORM,
        platform::CURRENT_ARCH,
    )
}

fn main_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main")
}

fn show_main(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn navigate(app: &AppHandle, url: &str) {
    if let (Some(w), Ok(u)) = (main_window(app), url.parse()) {
        let _ = w.navigate(u);
    }
}

/// 在控制台里切到某个 hash 路由（只在 Daemon 同源页面上生效）；hash 由调用方从固定模板 + 校验过的 id 拼出
fn route(app: &AppHandle, hash: &str) {
    let port = shared(app).settings.port;
    if let (Some(w), Ok(h)) = (main_window(app), serde_json::to_string(hash)) {
        let _ = w.eval(format!(
            "if(location.origin==='http://127.0.0.1:{port}')location.hash={h};"
        ));
    }
    show_main(app);
}

/// 错误页只接收固定的错误码，文案在本地页面里（不把任何外部文本带进页面）
fn show_error(app: &AppHandle, code: &str) {
    debug_assert!(code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'));
    navigate(app, &format!("tauri://localhost/error.html?code={code}"));
    show_main(app);
}

fn shared(app: &AppHandle) -> Arc<Shared> {
    app.state::<Arc<Shared>>().inner().clone()
}

/// Daemon 从哪来（Phase 3c §7.1）：release 一律用安装包内的运行时；dev 用本机 Node + 仓库源码。返回错误页代码
fn resolve_runtime(
    app: &AppHandle,
    settings: &Settings,
    shell_env: &env::ShellEnv,
) -> Result<runtime::Runtime, &'static str> {
    if !cfg!(debug_assertions) {
        let dir = app
            .path()
            .resource_dir()
            .map_err(|_| "bundle_incomplete")?
            .join("runtime");
        return runtime::packaged(&dir, std::path::Path::new(&shell_env.home)).map_err(|e| {
            host_log(app, &e);
            "bundle_incomplete"
        });
    }
    let repo = settings.repo().map_err(|_| "repo_missing")?;
    if !repo.join("packages/web/dist/index.html").is_file() {
        return Err("web_not_built");
    }
    let node = env::which(runtime::NODE_BIN, &shell_env.path)
        .or_else(|| env::which("node", &shell_env.path))
        .ok_or("node_missing")?;
    let mut ver_cmd = Command::new(&node);
    ver_cmd.arg("--version");
    platform::hide_console_window(&mut ver_cmd);
    let ver = ver_cmd
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    if env::node_major(&ver).unwrap_or(0) < 26 {
        return Err("node_too_old");
    }
    Ok(runtime::from_repo(&repo, node))
}

/// 拉起 Daemon（在后台线程里跑：登录 Shell 解析与 node 检测可能要几秒）
fn start_daemon(app: AppHandle) {
    std::thread::spawn(move || {
        let s = shared(&app);
        // 正在替换应用：不能再拉起旧版后台服务
        if s.install.phase() == Phase::Installing {
            return;
        }
        navigate(&app, "tauri://localhost/index.html");
        let shell_env = env::resolve(Duration::from_secs(5));
        // 先开日志：找运行时失败的原因也要能在「查看日志」里看到
        let log = match logs::DaemonLog::open(&s.log_dir) {
            Ok(l) => l,
            Err(_) => return show_error(&app, "spawn_failed"),
        };
        *s.last_log.lock().unwrap() = Some(log.path.clone());
        *s.log.lock().unwrap() = Some(log.clone());
        if let Some(w) = &shell_env.warning {
            log.line(
                "host",
                &format!("登录 Shell 环境解析失败，已用常见目录兜底：{w}"),
            );
        }
        let runtime = match resolve_runtime(&app, &s.settings, &shell_env) {
            Ok(rt) => rt,
            Err(code) => return show_error(&app, code),
        };
        let gen = s.generation.fetch_add(1, Ordering::SeqCst) + 1;
        *s.fatal.lock().unwrap() = None;
        *s.ready.lock().unwrap() = None;
        log.line(
            "host",
            &format!(
                "XKeel 桌面壳 {}：{}",
                env!("CARGO_PKG_VERSION"),
                if runtime.web_dir.is_some() {
                    "使用安装包内的 Node 与 Daemon"
                } else {
                    "开发模式：使用本机 Node 与仓库源码"
                }
            ),
        );
        let launch = Launch {
            runtime,
            port: s.settings.port,
            company_dir: s.settings.company_dir.clone(),
            env: shell_env,
            log,
        };
        let handle = app.clone();
        let on = Arc::new(move |e: Event| on_daemon_event(&handle, gen, e));
        match Daemon::spawn(&launch, on) {
            Ok(d) => *s.daemon.lock().unwrap() = Some(Arc::new(d)),
            Err(_) => return show_error(&app, "spawn_failed"),
        }
        // READY 超时
        std::thread::sleep(READY_TIMEOUT);
        if s.generation.load(Ordering::SeqCst) == gen
            && s.ready.lock().unwrap().is_none()
            && s.fatal.lock().unwrap().is_none()
        {
            *s.fatal.lock().unwrap() = Some("ready_timeout".into());
            stop_daemon(&s);
            show_error(&app, "ready_timeout");
        }
    });
}

fn stop_daemon(s: &Shared) {
    // 先换代：旧进程的退出事件不再触发自动重启
    s.generation.fetch_add(1, Ordering::SeqCst);
    let d = s.daemon.lock().unwrap().take();
    *s.ready.lock().unwrap() = None;
    if let Some(d) = d {
        d.shutdown(SHUTDOWN_GRACE);
    }
}

fn on_daemon_event(app: &AppHandle, gen: u64, e: Event) {
    let s = shared(app);
    if s.generation.load(Ordering::SeqCst) != gen || s.quitting.load(Ordering::SeqCst) {
        return;
    }
    match e {
        Event::Msg(HostMsg::Ready(r)) => {
            if !valid_ready(&r) || r.port != s.settings.port {
                *s.fatal.lock().unwrap() = Some("protocol_mismatch".into());
                let s2 = s.clone();
                std::thread::spawn(move || stop_daemon(&s2));
                return show_error(app, "protocol_mismatch");
            }
            if r.version.as_deref() != Some(env!("CARGO_PKG_VERSION")) {
                host_log(
                    app,
                    &format!(
                        "版本不一致：桌面壳 {}，Daemon {}（开发模式下正常；安装包里出现说明打包有误）",
                        env!("CARGO_PKG_VERSION"),
                        r.version.as_deref().unwrap_or("未知")
                    ),
                );
            }
            let url = r.login_url.clone();
            *s.ready.lock().unwrap() = Some(r.clone());
            navigate(app, &url);
            start_watcher(app.clone(), gen, r);
        }
        Event::Msg(HostMsg::Login(url)) => {
            if valid_login_url(&url, s.settings.port) {
                navigate(app, &url);
                show_main(app);
            }
        }
        Event::Msg(HostMsg::LoginRateLimited) => {}
        Event::Msg(HostMsg::Fatal(code)) => {
            let code = match code.as_str() {
                "port_in_use" | "config_invalid" => code,
                _ => "daemon_crashed".into(),
            };
            *s.fatal.lock().unwrap() = Some(code.clone());
            show_error(app, &code);
        }
        Event::Exited(code) => {
            *s.daemon.lock().unwrap() = None;
            *s.ready.lock().unwrap() = None;
            if s.fatal.lock().unwrap().is_some() {
                return;
            }
            // 退出码 2 = 端口被占用（万一 XKEEL_FATAL 行没读到）：不进自动重启循环
            if code == Some(2) {
                *s.fatal.lock().unwrap() = Some("port_in_use".into());
                return show_error(app, "port_in_use");
            }
            let mut r = s.restarts.lock().unwrap();
            r.retain(|t| t.elapsed() < RESTART_WINDOW);
            if r.len() >= MAX_AUTO_RESTARTS {
                drop(r);
                return show_error(app, "daemon_crashed");
            }
            r.push(Instant::now());
            drop(r);
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                start_daemon(app);
            });
        }
    }
}

/// 有员工正在跑任务或正在对话的人数（只读密钥查 /api/overview；查不到按 0）
fn busy_count(s: &Shared) -> usize {
    let Some(r) = s.ready.lock().unwrap().clone() else {
        return 0;
    };
    let Ok(key) = std::fs::read_to_string(&r.read_key_file) else {
        return 0;
    };
    let Ok((200, body)) = http::get(r.port, "/api/overview", key.trim(), Duration::from_secs(3))
    else {
        return 0;
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) else {
        return 0;
    };
    v["employees"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|e| e["status"] == "busy" || e["chatBusy"] == true)
                .count()
        })
        .unwrap_or(0)
}

fn quit_flow(app: AppHandle) {
    std::thread::spawn(move || {
        let s = shared(&app);
        if s.quitting.load(Ordering::SeqCst) || s.install.phase() == Phase::Installing {
            return;
        }
        let busy = busy_count(&s);
        let msg = format!(
            "还有 {busy} 个 Bot 正在工作。退出 XKeel 会停止 Daemon，正在进行的工作会中断。确定退出吗？"
        );
        if busy > 0 && !platform::confirm_quit(&app, &msg) {
            return;
        }
        s.quitting.store(true, Ordering::SeqCst);
        stop_daemon(&s);
        app.exit(0);
    });
}

// ───── HostBridge 命令（设计 §7）：参数只有 taskId 或 http(s) URL，或没有参数 ─────

fn current_ready(app: &AppHandle) -> Result<Ready, String> {
    shared(app)
        .ready
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Daemon 还没就绪".into())
}

#[tauri::command(async)]
fn reveal_task(app: AppHandle, task_id: String) -> Result<(), String> {
    let path = bridge::task_worktree(&current_ready(&app)?, &task_id)?;
    bridge::reveal(&path)
}

#[tauri::command(async)]
fn open_task_in_ide(app: AppHandle, task_id: String) -> Result<(), String> {
    let s = shared(&app);
    let ide_key = s
        .settings
        .ide
        .as_deref()
        .filter(|k| bridge::ide(k).is_some())
        .ok_or("没有设置 IDE（desktop.json 的 ide）")?;
    let path = bridge::task_worktree(&current_ready(&app)?, &task_id)?;
    bridge::open_in(ide_key, &path)
}

#[tauri::command(async)]
fn open_external(url: String) -> Result<(), String> {
    bridge::open_url(&bridge::check_external(&url)?)
}

#[tauri::command(async)]
fn get_update_state(app: AppHandle) -> HostUpdateState {
    host_update_state(&app)
}

#[tauri::command(async)]
fn check_for_updates(app: AppHandle) -> HostUpdateState {
    run_update_check(&app, updater::CheckTrigger::Manual);
    host_update_state(&app)
}

/// 不接收任何 URL 参数：仅打开壳内已通过白名单校验的官方 Release 页面
#[tauri::command(async)]
fn open_update_page(app: AppHandle) -> Result<(), String> {
    open_verified_update_page(&app)
}

/// 下载的版本与网址都由壳决定，网页不能指定
#[tauri::command(async)]
fn start_update_download(app: AppHandle) -> Result<(), String> {
    start_download(&app)
}

#[tauri::command(async)]
fn cancel_update_download(app: AppHandle) {
    let s = shared(&app);
    if let Some(run) = s.install.cancel() {
        abort_download(&s, run);
        host_log(&app, "已取消下载更新");
        emit_update_state(&app);
    }
}

#[tauri::command(async)]
fn install_update_and_restart(app: AppHandle) -> Result<(), String> {
    install_and_restart(&app)
}

/// 系统目录选择框：网页不能指定起始路径或选项；取消返回 null。选中的路径仍由 Daemon 校验
#[tauri::command(async)]
fn pick_directory(app: AppHandle) -> Result<Option<String>, String> {
    platform::pick_directory(&app, main_window(&app).as_ref())
}

// ───── 轻量更新：托盘联动、单次去重通知与同源事件派发 ─────

fn open_verified_update_page(app: &AppHandle) -> Result<(), String> {
    let url = shared(app).update.verified_release_url()?;
    bridge::open_url(&url)?;
    host_log(app, "已打开经过校验的官方 Release 下载页");
    Ok(())
}

/// 托盘与通知的入口：打开更新弹窗（不能在应用内更新时，弹窗会说明原因）；页面没就绪才直接打开下载页
fn open_update_entry(app: &AppHandle) -> Result<(), String> {
    let s = shared(app);
    if s.ready.lock().unwrap().is_none() {
        return open_verified_update_page(app);
    }
    show_main(app);
    dispatch_page_event(app, "xkeel:open-update");
    Ok(())
}

/// 仅向 Daemon 同源页面派发无参数事件，前端收到后再调用 getUpdateState() 拉取结构化状态（零远端文本拼接）
fn emit_update_state(app: &AppHandle) {
    dispatch_page_event(app, "xkeel:update-state");
}

fn dispatch_page_event(app: &AppHandle, event: &'static str) {
    let port = shared(app).settings.port;
    if let Some(w) = main_window(app) {
        let _ = w.eval(format!(
            "if(location.origin==='http://127.0.0.1:{port}')window.dispatchEvent(new CustomEvent('{event}'));"
        ));
    }
}

fn sync_update_tray(app: &AppHandle) {
    let s = shared(app);
    let state = s.update.state();
    let in_flight = s.update.in_flight();
    let (status_text, status_enabled) = updater::tray_status_label(&state);
    if let Some(item) = s.update_status_item.lock().unwrap().as_ref() {
        let _ = item.set_text(status_text);
        let _ = item.set_enabled(status_enabled);
    }
    let (check_text, check_enabled) = updater::tray_check_label(in_flight, &state);
    if let Some(item) = s.update_check_item.lock().unwrap().as_ref() {
        let _ = item.set_text(check_text);
        let _ = item.set_enabled(check_enabled);
    };
}

fn notify_update_if_needed(app: &AppHandle, state: &updater::UpdateState) {
    if state.status != updater::UpdateStatus::Available {
        return;
    }
    let Some(ver) = state.latest_version.as_deref() else {
        return;
    };
    let focused = main_window(app)
        .is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
    if focused {
        return;
    }
    let Some((title, body)) = updater::update_notification_copy(ver) else {
        return;
    };
    let s = shared(app);
    if !s.update.claim_notification(ver) {
        return;
    }
    let id = s.notify_seq.fetch_add(1, Ordering::SeqCst) + 1;
    s.notify_targets
        .lock()
        .unwrap()
        .insert(id, NotifyTarget::Update);
    let result = app
        .notification()
        .builder()
        .id(id)
        .title(title)
        .body(body)
        .show();
    host_log(
        app,
        &match result {
            Ok(()) => format!("已发出新版本系统通知（v{ver}，通知 #{id}）"),
            Err(e) => format!("新版本系统通知发送失败（v{ver}）：{e}"),
        },
    );
}

fn host_update_state(app: &AppHandle) -> HostUpdateState {
    let s = shared(app);
    let check = s.update.state();
    let available = check.status == updater::UpdateStatus::Available;
    HostUpdateState {
        check,
        install: s.install.state(available),
    }
}

// ───── 应用内更新：下载 → 用户点重启 → 停后台服务 → 替换 → 重启 ─────

fn abort_download(s: &Shared, run: u64) {
    let mut slot = s.download.lock().unwrap();
    if let Some((_, task)) = slot.take_if(|(r, _)| *r == run) {
        task.abort();
    }
}

fn start_download(app: &AppHandle) -> Result<(), String> {
    let s = shared(app);
    let check = s.update.state();
    let Some(expected) = check
        .latest_version
        .filter(|_| check.status == updater::UpdateStatus::Available)
    else {
        return Err("当前没有可下载的新版本".into());
    };
    if let Some(b) = s.install.blocked() {
        return Err(b.message().into());
    }
    let Some(run) = s.install.begin() else {
        return Ok(());
    };
    host_log(app, &format!("开始下载更新 v{expected}"));
    emit_update_state(app);
    let app2 = app.clone();
    let mut slot = s.download.lock().unwrap();
    // 拿到锁之前可能已被取消，甚至又重新开始
    if !s.install.is_current(run) {
        return Ok(());
    }
    let task = tauri::async_runtime::spawn(async move {
        let s = shared(&app2);
        let line = match download_package(&app2, run, &expected).await {
            Ok(p) => s
                .install
                .finish(run, p)
                .then(|| format!("更新 v{expected} 已下载并通过校验，等待重启")),
            Err((copy, detail)) => s
                .install
                .fail(run, copy)
                .then(|| format!("下载更新失败：{}", clean(&detail, 200))),
        };
        if let Some(line) = line {
            host_log(&app2, &line);
            emit_update_state(&app2);
        }
    });
    *slot = Some((run, task));
    Ok(())
}

async fn download_package(
    app: &AppHandle,
    run: u64,
    expected: &str,
) -> Result<ReadyPackage, (&'static str, String)> {
    let fail = |e: tauri_plugin_updater::Error| (updater_install::error_copy(&e), e.to_string());
    let update = app
        .updater_builder()
        .configure_client(|c| {
            c.connect_timeout(updater_install::CONNECT_TIMEOUT)
                .read_timeout(updater_install::STALL_TIMEOUT)
        })
        .build()
        .map_err(fail)?
        .check()
        .await
        .map_err(fail)?
        .ok_or((
            updater_install::ERR_MANIFEST,
            "更新清单里没有更高的版本".to_owned(),
        ))?;
    if !updater_install::accept_candidate(
        &update.version,
        update.download_url.as_str(),
        expected,
        env!("CARGO_PKG_VERSION"),
        updater::CURRENT_OS,
        updater::CURRENT_ARCH,
    ) {
        return Err((
            updater_install::ERR_UNTRUSTED,
            "更新清单的版本或下载地址与预期不符".into(),
        ));
    }
    let s = shared(app);
    let bytes = update
        .download(
            |n, total| match s.install.progress(run, n as u64, total, Instant::now()) {
                Progress::Quiet => {}
                Progress::Emit => emit_update_state(app),
                Progress::Stop => abort_download(&s, run),
                Progress::TooLarge => {
                    host_log(app, "下载更新失败：更新包超过大小上限");
                    abort_download(&s, run);
                    emit_update_state(app);
                }
            },
            || {},
        )
        .await
        .map_err(fail)?;
    Ok(ReadyPackage { update, bytes })
}

/// 用户取消确认时什么都不变；替换失败时重新拉起后台服务，继续用旧版
fn install_and_restart(app: &AppHandle) -> Result<(), String> {
    let s = shared(app);
    if s.install.phase() != Phase::Ready {
        return Err("更新还没有下载好".into());
    }
    let busy = busy_count(&s);
    let msg =
        format!("还有 {busy} 个 Bot 正在工作。重启更新会中断正在进行的工作。确定现在更新吗？");
    // 确认框开着时用户可能已从托盘退出
    let confirm = || platform::confirm_update(app, &msg) && !s.quitting.load(Ordering::SeqCst);
    let Some(package) = s.install.confirm_then_take(busy, confirm) else {
        return Ok(());
    };
    emit_update_state(app);
    host_log(
        app,
        &format!("正在安装更新 v{}", clean(&package.update.version, 30)),
    );
    stop_daemon(&s);
    // 替换期间不设 quitting：此时 ⌘Q 或关机会被拦下，避免只换到一半。
    // Windows 上安装程序启动后，更新组件直接 process::exit，不经过退出事件，也不会返回
    match package.update.install(&package.bytes) {
        Ok(()) => {
            host_log(app, "更新已安装，正在重启");
            s.quitting.store(true, Ordering::SeqCst);
            app.request_restart();
            Ok(())
        }
        Err(e) => {
            host_log(
                app,
                &format!(
                    "安装更新失败，继续使用当前版本：{}",
                    clean(&e.to_string(), 200)
                ),
            );
            s.install.install_failed();
            start_daemon(app.clone());
            show_main(app);
            Err(updater_install::ERR_INSTALL.into())
        }
    }
}

fn run_update_check(app: &AppHandle, trigger: updater::CheckTrigger) -> updater::UpdateState {
    let s = shared(app);
    if s.install.holds_version() {
        return s.update.state();
    }
    let before = s.update.state().latest_version;
    let report = s.update.check_now(trigger, || {
        sync_update_tray(app);
        emit_update_state(app);
    });
    if let Some(line) = &report.log_line {
        host_log(app, line);
    }
    sync_update_tray(app);
    let cleared = report.state.latest_version != before && s.install.clear_failure();
    if report.changed || report.fetched || cleared {
        emit_update_state(app);
    }
    notify_update_if_needed(app, &report.state);
    report.state
}

fn sleep_until_quit(s: &Shared, total: Duration) -> bool {
    let deadline = Instant::now() + total;
    while Instant::now() < deadline {
        if s.quitting.load(Ordering::SeqCst) {
            return true;
        }
        let remain = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(remain.min(Duration::from_millis(500)));
    }
    s.quitting.load(Ordering::SeqCst)
}

fn start_update_loop(app: AppHandle) {
    let s = shared(&app);
    if !updater::should_auto_check(
        s.settings.check_updates,
        updater::is_env_disabled(),
        cfg!(debug_assertions),
    ) {
        return;
    }
    std::thread::spawn(move || {
        let s = shared(&app);
        if sleep_until_quit(&s, updater::INITIAL_DELAY) {
            return;
        }
        loop {
            if s.quitting.load(Ordering::SeqCst) {
                return;
            }
            let _ = run_update_check(&app, updater::CheckTrigger::Auto);
            if sleep_until_quit(&s, updater::POLL_INTERVAL) {
                return;
            }
        }
    });
}

// ───── 角标与通知（设计 §8）─────

fn set_inbox_count(app: &AppHandle, n: usize) {
    if let Some(w) = main_window(app) {
        let _ = w.set_badge_count(if n > 0 { Some(n as i64) } else { None });
    }
    if let Some(item) = shared(app).inbox_item.lock().unwrap().as_ref() {
        let _ = item.set_text(if n > 0 {
            format!("收件箱（{n}）")
        } else {
            "收件箱".into()
        });
    }
}

/// 去掉控制字符并截断：通知会出现在锁屏上，不放命令参数与员工原文
fn clean(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect()
}

fn notify(
    app: &AppHandle,
    ready: &Ready,
    key: &str,
    item: &watcher::Item,
    names: &HashMap<String, String>,
) {
    let s = shared(app);
    let who = item
        .employee_id
        .as_ref()
        .and_then(|id| names.get(id))
        .map(|n| clean(n, 30))
        .unwrap_or_else(|| "Bot".into());
    let (title, body) = match item.kind {
        watcher::Kind::Approval => {
            let tool = http::get(
                ready.port,
                &format!("/api/tasks/{}", item.task_id),
                key,
                Duration::from_secs(3),
            )
            .ok()
            .and_then(|(_, b)| serde_json::from_str::<serde_json::Value>(&b).ok())
            .and_then(|v| v["pendingApproval"]["toolName"].as_str().map(str::to_owned))
            .filter(|t| {
                t.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_:.-".contains(c))
            })
            .map(|t| clean(&t, 48));
            (
                format!("{who}请求审批"),
                tool.map_or_else(
                    || "有一个高危操作等你批准。".into(),
                    |t| format!("工具：{t}。点此处理。"),
                ),
            )
        }
        watcher::Kind::Question => (format!("{who}有问题需要你回答"), "点此查看并回答。".into()),
    };
    let id = s.notify_seq.fetch_add(1, Ordering::SeqCst) + 1;
    s.notify_targets
        .lock()
        .unwrap()
        .insert(id, NotifyTarget::Task(item.task_id.clone()));
    let kind = match item.kind {
        watcher::Kind::Approval => "审批",
        watcher::Kind::Question => "问题",
    };
    let short: String = item.task_id.chars().take(8).collect();
    let result = app
        .notification()
        .builder()
        .id(id)
        .title(title)
        .body(body)
        .show();
    host_log(
        app,
        &match result {
            Ok(()) => format!("已发出系统通知：{kind}（任务 {short}…，通知 #{id}）"),
            Err(e) => format!("系统通知发送失败：{kind}（任务 {short}…）：{e}"),
        },
    );
}

/// 壳自己的诊断写进当前 Daemon 日志（「查看日志」能看到）
fn host_log(app: &AppHandle, msg: &str) {
    if let Some(log) = shared(app).log.lock().unwrap().as_ref() {
        log.line("host", msg);
    }
}

fn start_watcher(app: AppHandle, gen: u64, ready: Ready) {
    std::thread::spawn(move || {
        let s = shared(&app);
        let stop =
            || s.generation.load(Ordering::SeqCst) != gen || s.quitting.load(Ordering::SeqCst);
        let mut seen = HashSet::new();
        let mut refresh = |seed: bool| -> Result<(), String> {
            let key = std::fs::read_to_string(&ready.read_key_file).map_err(|e| e.to_string())?;
            let key = key.trim();
            let (status, body) = http::get(ready.port, "/api/inbox", key, Duration::from_secs(3))?;
            if status != 200 {
                return Err(format!("inbox 返回 {status}"));
            }
            let v: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
            let snap = watcher::parse_inbox(&v);
            let fresh = watcher::new_items(&mut seen, &snap, seed);
            set_inbox_count(&app, snap.total);
            let focused = main_window(&app).is_some_and(|w| {
                w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false)
            });
            if fresh.is_empty() || focused {
                return Ok(());
            }
            let names: HashMap<String, String> =
                http::get(ready.port, "/api/overview", key, Duration::from_secs(3))
                    .ok()
                    .and_then(|(_, b)| serde_json::from_str::<serde_json::Value>(&b).ok())
                    .and_then(|v| v["employees"].as_array().cloned())
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|e| {
                        Some((e["id"].as_str()?.to_owned(), e["name"].as_str()?.to_owned()))
                    })
                    .collect();
            for item in &fresh {
                notify(&app, &ready, key, item, &names);
            }
            Ok(())
        };
        watcher::run(ready.port, &ready.read_key_file, &stop, &mut refresh);
    });
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let s = shared(app);
    let open = MenuItem::with_id(app, "open", "打开 XKeel", true, None::<&str>)?;
    let inbox = MenuItem::with_id(app, "inbox", "收件箱", true, None::<&str>)?;
    *s.inbox_item.lock().unwrap() = Some(inbox.clone());
    let relogin = MenuItem::with_id(app, "relogin", "重新登录", true, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "重启 Daemon", true, None::<&str>)?;
    let logs = MenuItem::with_id(app, "logs", "查看日志", true, None::<&str>)?;
    let sep_update = PredefinedMenuItem::separator(app)?;
    let update_state = s.update.state();
    let (status_text, status_enabled) = updater::tray_status_label(&update_state);
    let update_status = MenuItem::with_id(
        app,
        "update_status",
        status_text,
        status_enabled,
        None::<&str>,
    )?;
    *s.update_status_item.lock().unwrap() = Some(update_status.clone());
    let (check_text, check_enabled) =
        updater::tray_check_label(s.update.in_flight(), &update_state);
    let update_check =
        MenuItem::with_id(app, "update_check", check_text, check_enabled, None::<&str>)?;
    *s.update_check_item.lock().unwrap() = Some(update_check.clone());
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出 XKeel", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &inbox,
            &relogin,
            &restart,
            &logs,
            &sep_update,
            &update_status,
            &update_check,
            &sep,
            &quit,
        ],
    )?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("XKeel")
        .menu(&menu)
        .show_menu_on_left_click(true);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, ev| match ev.id().as_ref() {
        "open" => show_main(app),
        "inbox" => route(app, "#/inbox"),
        "relogin" => {
            let d = shared(app).daemon.lock().unwrap().clone();
            match d {
                Some(d) if d.running() => {
                    d.request_login();
                }
                _ => start_daemon(app.clone()),
            }
        }
        "restart" => {
            let app = app.clone();
            std::thread::spawn(move || {
                let s = shared(&app);
                s.restarts.lock().unwrap().clear();
                stop_daemon(&s);
                start_daemon(app);
            });
        }
        "logs" => {
            let app = app.clone();
            std::thread::spawn(move || {
                let s = shared(&app);
                let target = s
                    .last_log
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| s.log_dir.clone());
                if let Err(e) = platform::reveal_path(&target) {
                    host_log(&app, &format!("打开日志位置失败：{e}"));
                }
            });
        }
        "update_status" => {
            let app = app.clone();
            std::thread::spawn(move || {
                if let Err(e) = open_update_entry(&app) {
                    host_log(&app, &format!("打开更新页失败：{e}"));
                }
            });
        }
        "update_check" => {
            let app = app.clone();
            std::thread::spawn(move || {
                let _ = run_update_check(&app, updater::CheckTrigger::Manual);
            });
        }
        "quit" => quit_flow(app.clone()),
        _ => {}
    })
    .build(app)?;
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app)
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            reveal_task,
            open_task_in_ide,
            open_external,
            get_update_state,
            check_for_updates,
            open_update_page,
            start_update_download,
            cancel_update_download,
            install_update_and_restart,
            pick_directory
        ])
        .setup(|app| {
            let h = app.handle().clone();
            let cfg_dir = app.path().app_config_dir()?;
            let log_dir = app.path().app_log_dir()?;
            let (settings, settings_err) = match Settings::load(&cfg_dir.join("desktop.json")) {
                Ok(s) => (s, false),
                Err(_) => (Settings::default(), true),
            };
            let port = settings.port;
            let ide = settings.ide.clone().filter(|k| bridge::ide(k).is_some());
            let update = Arc::new(updater::UpdateManager::new(
                env!("CARGO_PKG_VERSION"),
                updater::is_env_disabled(),
            ));
            app.manage(Arc::new(Shared {
                settings,
                log_dir,
                update,
                ..Default::default()
            }));
            // 远程源（Daemon 页面）：拖动窗口的两个内置权限 + HostBridge 最小权限命令；不给通知、fs、shell 等任何插件权限
            app.add_capability(
                CapabilityBuilder::new("daemon-page")
                    .remote(format!("http://127.0.0.1:{port}/*"))
                    .window("main")
                    .permission("core:window:allow-start-dragging")
                    .permission("core:window:allow-internal-toggle-maximize")
                    .permission("allow-reveal-task")
                    .permission("allow-open-task-in-ide")
                    .permission("allow-open-external")
                    .permission("allow-get-update-state")
                    .permission("allow-check-for-updates")
                    .permission("allow-open-update-page")
                    .permission("allow-start-update-download")
                    .permission("allow-cancel-update-download")
                    .permission("allow-install-update-and-restart")
                    .permission("allow-pick-directory"),
            )?;
            // 点通知：分派到对应任务或已校验的更新下载页，互不干扰
            let tap = h.clone();
            app.notification().on_action(move |p| {
                let target = p.notification().and_then(|n| {
                    shared(&tap)
                        .notify_targets
                        .lock()
                        .unwrap()
                        .get(&n.id())
                        .cloned()
                });
                let action = resolve_notify_action(target.as_ref());
                host_log(
                    &tap,
                    &format!(
                        "点击了系统通知（动作 {}，{}）",
                        clean(p.action_id(), 20),
                        match &action {
                            NotifyAction::UpdatePage => "查看更新",
                            NotifyAction::Task(_) => "跳到对应任务",
                            NotifyAction::Inbox => "打开收件箱",
                        }
                    ),
                );
                match action {
                    NotifyAction::UpdatePage => {
                        let app = tap.clone();
                        std::thread::spawn(move || {
                            if let Err(e) = open_update_entry(&app) {
                                host_log(&app, &format!("点击更新通知打开下载页失败：{e}"));
                            }
                        });
                    }
                    NotifyAction::Task(task) => route(&tap, &format!("#/inbox?task={task}")),
                    NotifyAction::Inbox => route(&tap, "#/inbox"),
                }
            })?;
            let builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("XKeel")
                    .inner_size(1360.0, 860.0)
                    .min_inner_size(960.0, 600.0)
                    .initialization_script(init_script(port, ide.as_deref()));
            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true);
            builder.build()?;
            build_tray(&h)?;
            if settings_err {
                show_error(&h, "settings_invalid");
            } else {
                start_daemon(h.clone());
                start_update_loop(h);
            }
            Ok(())
        })
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                if !shared(w.app_handle()).quitting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = w.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("启动 XKeel 桌面壳失败");

    app.run(|app, e| {
        #[allow(clippy::single_match)]
        match e {
            RunEvent::ExitRequested { api, .. } if !shared(app).quitting.load(Ordering::SeqCst) => {
                api.prevent_exit();
                quit_flow(app.clone());
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_main(app),
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_script_only_on_daemon_origin_and_exposes_listed_commands() {
        let s = init_script(3737, None);
        assert!(s.contains("location.port!=='3737'"));
        assert!(s.contains("location.hostname!=='127.0.0.1'"));
        assert!(s.contains("el.dataset.host='desktop'"));
        assert!(s.contains(&format!(
            "el.dataset.platform={}",
            serde_json::to_string(platform::CURRENT_PLATFORM).unwrap()
        )));
        assert!(s.contains(&format!(
            "platform:{},arch:{}",
            serde_json::to_string(platform::CURRENT_PLATFORM).unwrap(),
            serde_json::to_string(platform::CURRENT_ARCH).unwrap()
        )));
        assert!(s.contains("ide:null"), "默认不设 IDE");
        let cmds: Vec<&str> = s
            .match_indices("inv('")
            .map(|(i, _)| &s[i + 5..i + 5 + s[i + 5..].find('\'').unwrap()])
            .collect();
        assert_eq!(
            cmds,
            [
                "reveal_task",
                "open_task_in_ide",
                "open_external",
                "get_update_state",
                "check_for_updates",
                "open_update_page",
                "start_update_download",
                "cancel_update_download",
                "install_update_and_restart",
                "pick_directory"
            ]
        );
        assert!(
            s.contains("pickDirectory:()=>inv('pick_directory')\n"),
            "pickDirectory 不接收路径或选项"
        );
        assert!(
            s.contains("openUpdatePage:()=>inv('open_update_page')"),
            "openUpdatePage 不接收任何 URL 参数"
        );
        for call in [
            "startUpdateDownload:()=>inv('start_update_download')",
            "cancelUpdateDownload:()=>inv('cancel_update_download')",
            "installUpdateAndRestart:()=>inv('install_update_and_restart')",
        ] {
            assert!(s.contains(call), "更新动作不接收参数：{call}");
        }
        assert!(init_script(3737, Some("vscode")).contains(r#"ide:"VS Code""#));
        assert!(
            init_script(3737, Some("/bin/sh")).contains("ide:null"),
            "白名单外的 IDE 当作没设"
        );

        let linux = init_script_for(3737, None, "linux", "x64");
        assert!(linux.contains(r#"el.dataset.platform="linux""#));
        assert!(linux.contains(r#"platform:"linux",arch:"x64""#));
        let win = init_script_for(3737, Some("cursor"), "windows", "x64");
        assert!(win.contains(r#"el.dataset.platform="windows""#));
        assert!(win.contains(r#"platform:"windows",arch:"x64",ide:"Cursor""#));
    }

    #[test]
    fn notify_target_routes_update_separately_from_tasks() {
        let valid_id = "0b9a7c1e-3f2d-4c5b-9a8e-1d2c3b4a5f60".to_owned();
        assert_eq!(
            resolve_notify_action(Some(&NotifyTarget::Update)),
            NotifyAction::UpdatePage
        );
        assert_eq!(
            resolve_notify_action(Some(&NotifyTarget::Task(valid_id.clone()))),
            NotifyAction::Task(valid_id)
        );
        assert_eq!(
            resolve_notify_action(Some(&NotifyTarget::Task("not-a-uuid".into()))),
            NotifyAction::Inbox
        );
        assert_eq!(resolve_notify_action(None), NotifyAction::Inbox);
    }

    #[test]
    fn notification_text_is_cleaned() {
        assert_eq!(clean("开发\n\u{7}小王", 30), "开发小王");
        assert_eq!(clean(&"字".repeat(50), 30).chars().count(), 30);
    }
}
