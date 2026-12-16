//! 拉起并监管 Node Daemon 子进程（设计 §5、§6.2、§6.4）。
//! stdin / stdout 只有本进程持有：登录链接经这里交给窗口，员工进程拿不到。

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::env::ShellEnv;
use crate::logs::DaemonLog;
use crate::protocol::{parse_line, HostMsg};
use crate::runtime::Runtime;

/// Node.js 安全加固参数（AC-2.1）：禁止通过 SIGUSR1 开启 Inspector 调试端口（127.0.0.1:9229）。
pub const DISABLE_SIGUSR1_FLAG: &str = "--disable-sigusr1";

pub struct Launch {
    pub runtime: Runtime,
    pub port: u16,
    pub company_dir: Option<PathBuf>,
    pub env: ShellEnv,
    pub log: DaemonLog,
}

#[derive(Debug)]
pub enum Event {
    Msg(HostMsg),
    Exited(Option<i32>),
}

pub struct Daemon {
    child: Arc<Mutex<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    pub pid: u32,
}

/// 构造拉起 Node Daemon 的命令（开发模式与自包含打包模式共用，强制在入口脚本之前加 `--disable-sigusr1`）。
fn build_command(l: &Launch) -> Command {
    let rt = &l.runtime;
    let mut cmd = Command::new(&rt.node);
    cmd.arg(DISABLE_SIGUSR1_FLAG)
        .arg(&rt.entry)
        .current_dir(&rt.cwd)
        .env("PATH", &l.env.path)
        .env("HOME", &l.env.home)
        .env("XKEEL_HOST", "desktop")
        .env("XKEEL_PORT", l.port.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(lang) = &l.env.lang {
        cmd.env("LANG", lang);
    }
    if let Some(web) = &rt.web_dir {
        cmd.env("XKEEL_WEB_DIR", web);
    }
    if let Some(dir) = &l.company_dir {
        cmd.env("XKEEL_COMPANY_DIR", dir);
    }
    cmd
}

impl Daemon {
    pub fn spawn(l: &Launch, on: Arc<dyn Fn(Event) + Send + Sync>) -> std::io::Result<Self> {
        let mut cmd = build_command(l);
        let mut child = cmd.spawn()?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");

        let (log, cb) = (l.log.clone(), on.clone());
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                log.line("out", &line);
                if let Some(msg) = parse_line(&line) {
                    cb(Event::Msg(msg));
                }
            }
        });
        let log = l.log.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log.line("err", &line);
            }
        });
        let child = Arc::new(Mutex::new(child));
        let (watch, log) = (child.clone(), l.log.clone());
        std::thread::spawn(move || loop {
            let status = watch.lock().map(|mut c| c.try_wait()).unwrap_or(Ok(None));
            match status {
                Ok(Some(s)) => {
                    log.line("host", &format!("Daemon 退出：{s}"));
                    on(Event::Exited(s.code()));
                    return;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(300)),
                Err(e) => {
                    log.line("host", &format!("无法获取 Daemon 状态：{e}"));
                    on(Event::Exited(None));
                    return;
                }
            }
        });
        Ok(Self {
            child,
            stdin: Mutex::new(stdin),
            pid,
        })
    }

    fn send(&self, cmd: &str) -> bool {
        let Ok(mut g) = self.stdin.lock() else {
            return false;
        };
        match g.as_mut() {
            Some(s) => s
                .write_all(format!("{cmd}\n").as_bytes())
                .and_then(|_| s.flush())
                .is_ok(),
            None => false,
        }
    }

    /// 让 Daemon 再签发一个一次性登录链接（结果经 stdout 的 XKEEL_LOGIN 回来）
    pub fn request_login(&self) -> bool {
        self.send("login")
    }

    pub fn running(&self) -> bool {
        self.child
            .lock()
            .map(|mut c| matches!(c.try_wait(), Ok(None)))
            .unwrap_or(false)
    }

    fn wait_exit(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if !self.running() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        !self.running()
    }

    /// 优雅关闭：shutdown 指令 → 等 grace → SIGTERM → 等 5 秒 → SIGKILL
    pub fn shutdown(&self, grace: Duration) {
        if !self.running() {
            return;
        }
        self.send("shutdown");
        if self.wait_exit(grace) {
            return;
        }
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &self.pid.to_string()])
            .status();
        if self.wait_exit(Duration::from_secs(5)) {
            return;
        }
        if let Ok(mut c) = self.child.lock() {
            let _ = c.kill();
            // 等内核回收后再返回：否则调用方紧接着 running() 仍为 true，可能重复拉起
            let _ = c.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    //! 用一个假的「Daemon」脚本验证管道与监管逻辑（真实 Daemon 的协议由 packages/daemon/test/host-mode.test.ts 覆盖）
    use super::*;
    use std::ffi::OsStr;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use std::sync::mpsc;

    fn test_env() -> ShellEnv {
        ShellEnv {
            path: "/usr/bin:/bin".into(),
            home: "/tmp".into(),
            lang: None,
            warning: None,
        }
    }

    fn write_fake_node(dir: &std::path::Path) -> PathBuf {
        let bin = dir.join("fake-node");
        std::fs::write(
            &bin,
            "#!/bin/sh\nif [ \"$1\" != \"--disable-sigusr1\" ]; then\n  echo \"missing --disable-sigusr1: $1\" >&2\n  exit 99\nfi\nshift\nexec /bin/sh \"$@\"\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            let mut perm = std::fs::metadata(&bin).unwrap().permissions();
            perm.set_mode(0o755);
            std::fs::set_permissions(&bin, perm).unwrap();
        }
        bin
    }

    fn fake(name: &str, script: &str) -> (Daemon, mpsc::Receiver<String>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("xkeel-fake-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("packages/daemon/src")).unwrap();
        std::fs::write(dir.join("packages/daemon/src/main.ts"), script).unwrap();
        let fake_node = write_fake_node(&dir);
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let launch = Launch {
            runtime: crate::runtime::from_repo(&dir, fake_node),
            port: 3999,
            company_dir: None,
            env: test_env(),
            log: DaemonLog::open(&dir.join("logs")).unwrap(),
        };
        let d = Daemon::spawn(
            &launch,
            Arc::new(move |e| {
                let _ = tx.lock().unwrap().send(format!("{e:?}"));
            }),
        )
        .unwrap();
        (d, rx, dir)
    }

    #[test]
    fn dev_runtime_passes_disable_sigusr1_before_entry() {
        let dir = std::env::temp_dir().join(format!("xkeel-cmd-dev-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let launch = Launch {
            runtime: crate::runtime::from_repo(&dir, PathBuf::from("/opt/homebrew/bin/node")),
            port: 3737,
            company_dir: None,
            env: test_env(),
            log: DaemonLog::open(&dir.join("logs")).unwrap(),
        };
        let cmd = build_command(&launch);
        assert_eq!(cmd.get_program(), OsStr::new("/opt/homebrew/bin/node"));
        let args: Vec<&OsStr> = cmd.get_args().collect();
        let expected_entry = dir.join("packages/daemon/src/main.ts");
        assert_eq!(
            args,
            vec![OsStr::new("--disable-sigusr1"), expected_entry.as_os_str()],
            "开发模式必须在入口脚本之前强制传 --disable-sigusr1"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn packaged_runtime_passes_disable_sigusr1_before_entry() {
        let dir = std::env::temp_dir().join(format!("xkeel-cmd-pkg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let runtime_dir = dir.join("runtime");
        for f in crate::runtime::BUNDLED_FILES {
            let p = runtime_dir.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, "x").unwrap();
        }
        let runtime = crate::runtime::packaged(&runtime_dir, &dir).unwrap();
        let expected_node = runtime.node.clone();
        let expected_entry = runtime.entry.clone();
        let launch = Launch {
            runtime,
            port: 3737,
            company_dir: None,
            env: test_env(),
            log: DaemonLog::open(&dir.join("logs")).unwrap(),
        };
        let cmd = build_command(&launch);
        assert_eq!(cmd.get_program(), expected_node.as_os_str());
        let args: Vec<&OsStr> = cmd.get_args().collect();
        assert_eq!(
            args,
            vec![OsStr::new("--disable-sigusr1"), expected_entry.as_os_str()],
            "自包含打包模式必须在入口脚本之前强制传 --disable-sigusr1"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ready_login_and_graceful_shutdown() {
        // 假 Daemon：打印 READY；收到 login 回一行 LOGIN；收到 shutdown 退出 0；stdin 关闭也退出
        let script = r#"
echo "port=$XKEEL_PORT host=$XKEEL_HOST"
echo 'XKEEL_READY {"v":1,"port":3999,"loginUrl":"http://127.0.0.1:3999/auth/login?nonce=AAAAAAAAAAAAAAAAAAAAAAAA","mode":"setup","readKeyFile":"/x"}'
while read -r cmd; do
  case "$cmd" in
    login) echo 'XKEEL_LOGIN {"loginUrl":"http://127.0.0.1:3999/auth/login?nonce=BBBBBBBBBBBBBBBBBBBBBBBB"}' ;;
    shutdown) exit 0 ;;
  esac
done
exit 0
"#;
        let (d, rx, dir) = fake("ready", script);
        let first = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(first.starts_with("Msg(Ready("), "{first}");
        assert!(d.request_login());
        assert!(rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .contains("BBBB"));
        d.shutdown(Duration::from_secs(5));
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            "Exited(Some(0))"
        );
        let log = std::fs::read_dir(dir.join("logs"))
            .unwrap()
            .flatten()
            .next()
            .unwrap()
            .path();
        let text = std::fs::read_to_string(log).unwrap();
        assert!(
            text.contains("port=3999 host=desktop"),
            "环境变量传给了子进程"
        );
        assert!(
            !text.contains("AAAAAAAAAAAA") && !text.contains("BBBBBBBBBBBB"),
            "日志里的 nonce 已打码"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn stubborn_child_is_terminated() {
        // 不理 shutdown、也不理 SIGTERM：最终被 SIGKILL
        let script = "trap '' TERM\nwhile true; do sleep 1; done\n";
        let (d, rx, dir) = fake("stubborn", script);
        let t = Instant::now();
        d.shutdown(Duration::from_millis(300));
        assert!(!d.running());
        assert!(t.elapsed() < Duration::from_secs(8));
        assert!(rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .starts_with("Exited("));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
