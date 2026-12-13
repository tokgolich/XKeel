//! 角标与通知（设计 §8）：壳用只读密钥订阅 Daemon 的 SSE，只把它当「有变化」的信号；
//! 变化后节流 2 秒拉一次收件箱，与上一份快照比较差异决定提醒什么。网页零改动，窗口关了也照常工作。

use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use serde_json::Value;

pub const DEBOUNCE: Duration = Duration::from_secs(2);
/// 没有事件时的兜底刷新间隔
pub const SAFETY_REFRESH: Duration = Duration::from_secs(60);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Approval,
    Question,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub kind: Kind,
    pub task_id: String,
    pub employee_id: Option<String>,
}

impl Item {
    fn key(&self) -> String {
        format!("{:?}:{}", self.kind, self.task_id)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Snapshot {
    /// 与控制台左栏「收件箱 N」同口径：待批计划 + 待处理任务 + 待批提议
    pub total: usize,
    pub items: Vec<Item>,
}

/// 解析 `GET /api/inbox`（{ plans, tasks, proposals }）
pub fn parse_inbox(v: &Value) -> Snapshot {
    let len = |k: &str| v[k].as_array().map_or(0, Vec::len);
    let items = v["tasks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let kind = match t["state"].as_str()? {
                "APPROVAL_PENDING" => Kind::Approval,
                "NEEDS_INPUT" => Kind::Question,
                _ => return None,
            };
            Some(Item {
                kind,
                task_id: t["id"].as_str()?.to_owned(),
                employee_id: t["employeeId"].as_str().map(str::to_owned),
            })
        })
        .collect();
    Snapshot {
        total: len("plans") + len("tasks") + len("proposals"),
        items,
    }
}

/// 比较差异：返回新出现、需要提醒的事项；`seed` 为 true 时只记录不提醒（启动时的第一份快照）。
/// 离开收件箱的事项从 seen 里移除，同一任务再次进入（如第二次审批）会再提醒。
pub fn new_items(seen: &mut HashSet<String>, snap: &Snapshot, seed: bool) -> Vec<Item> {
    let now: HashSet<String> = snap.items.iter().map(Item::key).collect();
    seen.retain(|k| now.contains(k));
    let fresh: Vec<Item> = snap
        .items
        .iter()
        .filter(|i| !seen.contains(&i.key()))
        .cloned()
        .collect();
    seen.extend(now);
    if seed {
        Vec::new()
    } else {
        fresh
    }
}

/// SSE 流里出现了真正的事件（不是心跳注释）。tail 保存上一段末尾，防止 "event:" 被拆在两次读之间
pub fn has_event(tail: &mut Vec<u8>, chunk: &[u8]) -> bool {
    let mut buf = std::mem::take(tail);
    buf.extend_from_slice(chunk);
    let hit = buf.windows(6).any(|w| w == b"event:");
    let keep = buf.len().saturating_sub(5);
    *tail = buf[keep..].to_vec();
    hit
}

/// 连一次 SSE：每次读到数据或 1 秒超时都调 tick(是否有事件)；stop() 为真时返回 Ok，断线返回 Err
pub fn sse_once(
    port: u16,
    key: &str,
    after_seq: u64,
    stop: &dyn Fn() -> bool,
    tick: &mut dyn FnMut(bool),
) -> Result<(), String> {
    if key.contains(['\r', '\n']) {
        return Err("密钥格式不对".into());
    }
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut s =
        TcpStream::connect_timeout(&addr, Duration::from_secs(3)).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(1)))
        .map_err(|e| e.to_string())?;
    let req = format!(
        "GET /api/events?after_seq={after_seq} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {key}\r\nAccept: text/event-stream\r\n\r\n"
    );
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut head = Vec::new();
    let mut tail = Vec::new();
    let mut buf = [0u8; 8192];
    // 先读完响应头并确认 200
    let deadline = Instant::now() + Duration::from_secs(5);
    let body_start = loop {
        if let Some(i) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if Instant::now() > deadline {
            return Err("SSE 响应头超时".into());
        }
        match s.read(&mut buf) {
            Ok(0) => return Err("SSE 连接被关闭".into()),
            Ok(n) => head.extend_from_slice(&buf[..n]),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(e) => return Err(e.to_string()),
        }
    };
    let status = std::str::from_utf8(&head[..body_start])
        .ok()
        .and_then(|h| h.split_whitespace().nth(1))
        .unwrap_or("");
    if status != "200" {
        return Err(format!("SSE 返回 {status}"));
    }
    tick(has_event(&mut tail, &head[body_start..]));
    loop {
        if stop() {
            return Ok(());
        }
        match s.read(&mut buf) {
            Ok(0) => return Err("SSE 连接被关闭".into()),
            Ok(n) => tick(has_event(&mut tail, &buf[..n])),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                tick(false)
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// 常驻循环：取起始序号 → 刷新（第一次只播种）→ 订阅 SSE；有事件就节流刷新；断线指数退避重连（上限 30 秒）
pub fn run(
    port: u16,
    key_file: &str,
    stop: &dyn Fn() -> bool,
    refresh: &mut dyn FnMut(bool) -> Result<(), String>,
) {
    let mut backoff = Duration::from_secs(1);
    let mut seed = true;
    while !stop() {
        let attempt = (|| -> Result<(), String> {
            let key = std::fs::read_to_string(key_file).map_err(|e| e.to_string())?;
            let key = key.trim();
            let (status, body) =
                crate::http::get(port, "/api/overview", key, Duration::from_secs(3))?;
            if status != 200 {
                return Err(format!("overview 返回 {status}"));
            }
            let seq = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| v["seq"].as_u64())
                .unwrap_or(0);
            refresh(seed)?;
            seed = false;
            backoff = Duration::from_secs(1);
            let mut dirty: Option<Instant> = None;
            let mut last = Instant::now();
            let mut err: Option<String> = None;
            let r = sse_once(port, key, seq, stop, &mut |signal| {
                if signal {
                    dirty.get_or_insert_with(Instant::now);
                }
                let due = dirty.is_some_and(|t| t.elapsed() >= DEBOUNCE)
                    || last.elapsed() >= SAFETY_REFRESH;
                if due {
                    if let Err(e) = refresh(false) {
                        err = Some(e);
                    }
                    dirty = None;
                    last = Instant::now();
                }
            });
            r.and(err.map_or(Ok(()), Err))
        })();
        if attempt.is_ok() || stop() {
            continue;
        }
        let until = Instant::now() + backoff;
        while Instant::now() < until && !stop() {
            std::thread::sleep(Duration::from_millis(200));
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::net::TcpListener;

    fn item(kind: Kind, id: &str) -> Item {
        Item {
            kind,
            task_id: id.into(),
            employee_id: Some("dev".into()),
        }
    }

    #[test]
    fn parses_inbox() {
        let v = json!({
            "plans": [{"id": "p"}],
            "tasks": [
                {"id": "t1", "state": "APPROVAL_PENDING", "employeeId": "dev"},
                {"id": "t2", "state": "NEEDS_INPUT", "employeeId": null},
                {"id": "t3", "state": "FAILED", "employeeId": "dev"}
            ],
            "proposals": [{"id": "x"}, {"id": "y"}]
        });
        let s = parse_inbox(&v);
        assert_eq!(s.total, 6);
        assert_eq!(
            s.items,
            vec![
                item(Kind::Approval, "t1"),
                Item {
                    kind: Kind::Question,
                    task_id: "t2".into(),
                    employee_id: None
                }
            ]
        );
        assert_eq!(parse_inbox(&json!({})), Snapshot::default());
    }

    #[test]
    fn diff_seeds_then_alerts_once_and_realerts_after_leaving() {
        let mut seen = HashSet::new();
        let a = Snapshot {
            total: 1,
            items: vec![item(Kind::Approval, "t1")],
        };
        assert!(new_items(&mut seen, &a, true).is_empty(), "启动快照不提醒");
        assert!(
            new_items(&mut seen, &a, false).is_empty(),
            "已提醒过的不重复"
        );
        let b = Snapshot {
            total: 2,
            items: vec![item(Kind::Approval, "t1"), item(Kind::Question, "t2")],
        };
        assert_eq!(
            new_items(&mut seen, &b, false),
            vec![item(Kind::Question, "t2")]
        );
        assert!(new_items(&mut seen, &Snapshot::default(), false).is_empty());
        assert_eq!(
            new_items(&mut seen, &a, false),
            vec![item(Kind::Approval, "t1")],
            "同一任务第二次审批再提醒"
        );
        let c = Snapshot {
            total: 1,
            items: vec![item(Kind::Question, "t1")],
        };
        assert_eq!(
            new_items(&mut seen, &c, false),
            vec![item(Kind::Question, "t1")],
            "同任务换了类型算新事项"
        );
    }

    #[test]
    fn detects_events_across_reads_and_ignores_heartbeats() {
        let mut tail = Vec::new();
        assert!(!has_event(&mut tail, b": ping\n\n"));
        assert!(!has_event(&mut tail, b"1a\r\nid: 5\nev"));
        assert!(has_event(&mut tail, b"ent: task.transition\ndata: {}\n\n"));
        assert!(!has_event(
            &mut tail,
            b"data: {\"x\":\"no event here\"}\n\n"
        ));
    }

    #[test]
    fn sse_once_reads_a_real_stream() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let srv = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut req = [0u8; 1024];
            let n = s.read(&mut req).unwrap();
            let req = String::from_utf8_lossy(&req[..n]).to_string();
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").unwrap();
            s.write_all(b"8\r\n: ping\n\n\r\n").unwrap();
            std::thread::sleep(Duration::from_millis(100));
            s.write_all(b"2c\r\nid: 7\nevent: task.transition\ndata: {}\n\n\r\n")
                .unwrap();
            std::thread::sleep(Duration::from_millis(100));
            req
        });
        let mut signals = Vec::new();
        let r = sse_once(port, "k", 3, &|| false, &mut |s| signals.push(s));
        assert!(
            r.unwrap_err().contains("关闭"),
            "服务端断开后返回 Err 以便重连"
        );
        assert!(signals.contains(&true));
        let req = srv.join().unwrap();
        assert!(req.starts_with("GET /api/events?after_seq=3 HTTP/1.1\r\n"));
        assert!(req.contains("Authorization: Bearer k\r\n"));
    }

    #[test]
    fn sse_once_rejects_non_200() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut req = [0u8; 512];
            let _ = s.read(&mut req);
            s.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
                .unwrap();
        });
        assert_eq!(
            sse_once(port, "k", 0, &|| false, &mut |_| {}).unwrap_err(),
            "SSE 返回 401"
        );
    }
}
