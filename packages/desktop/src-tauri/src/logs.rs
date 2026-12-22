//! Daemon 输出日志：`<app_log_dir>/daemon-<启动时间>.log`，每行写入前打码（protocol::redact），保留 7 天。

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::protocol::redact;

pub const RETENTION: Duration = Duration::from_secs(7 * 24 * 3600);

#[derive(Clone)]
pub struct DaemonLog {
    pub path: PathBuf,
    file: Arc<Mutex<File>>,
}

impl DaemonLog {
    pub fn open(dir: &Path) -> std::io::Result<Self> {
        std::fs::create_dir_all(dir)?;
        prune(dir, SystemTime::now(), RETENTION);
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let path = dir.join(format!("daemon-{ts}.log"));
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        Ok(Self {
            path,
            file: Arc::new(Mutex::new(file)),
        })
    }

    pub fn line(&self, stream: &str, text: &str) {
        if let Ok(mut f) = self.file.lock() {
            let _ = writeln!(f, "[{stream}] {}", redact(text));
        }
    }
}

/// 删除超过保留期的 daemon-*.log
pub fn prune(dir: &Path, now: SystemTime, keep: Duration) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut n = 0;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !(name.starts_with("daemon-") && name.ends_with(".log")) {
            continue;
        }
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .map(|t| now.duration_since(t).unwrap_or_default() > keep)
            .unwrap_or(false);
        if old && std::fs::remove_file(e.path()).is_ok() {
            n += 1;
        }
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_redacted_and_prunes_only_old_daemon_logs() {
        let dir = std::env::temp_dir().join(format!("xkeel-logs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let log = DaemonLog::open(&dir).unwrap();
        log.line("out", "XKEEL_READY {\"loginUrl\":\"http://127.0.0.1:1/auth/login?nonce=SECRETSECRETSECRETSECRET\"}");
        let text = std::fs::read_to_string(&log.path).unwrap();
        assert!(!text.contains("SECRETSECRET"));
        assert!(text.contains("nonce=***"));
        // Windows NTFS 下必须先释放打开的日志文件句柄，否则 prune 后 remove_dir_all 会因 delete-pending 报 ERROR_DIR_NOT_EMPTY
        drop(log);
        std::fs::write(dir.join("other.txt"), "x").unwrap();
        let future = SystemTime::now() + Duration::from_secs(8 * 24 * 3600);
        assert_eq!(prune(&dir, future, RETENTION), 1, "只删 daemon-*.log");
        assert!(dir.join("other.txt").exists());
        assert_eq!(prune(&dir, SystemTime::now(), RETENTION), 0);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
