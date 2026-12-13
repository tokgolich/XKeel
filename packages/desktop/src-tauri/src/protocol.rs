//! Daemon 宿主协议（设计 §5）：stdout 上的 `MINKGO_READY` / `MINKGO_LOGIN` / `MINKGO_FATAL` 行。
//! 登录链接含一次性 nonce：只在内存里交给窗口导航，写日志前一律打码。

use serde::Deserialize;

pub const PROTOCOL_VERSION: u64 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    pub v: u64,
    pub port: u16,
    pub login_url: String,
    pub mode: String,
    pub read_key_file: String,
    /// 3c 起 Daemon 带版本号（旧 Daemon 没有）；与壳不一致只记警告（dev 模式下常见）
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostMsg {
    Ready(Ready),
    Login(String),
    LoginRateLimited,
    Fatal(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginLine {
    login_url: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct FatalLine {
    code: String,
}

/// 解析一行 stdout；不是协议行（或格式不对）返回 None
pub fn parse_line(line: &str) -> Option<HostMsg> {
    let (kind, body) = line.trim_end().split_once(' ')?;
    match kind {
        "MINKGO_READY" => serde_json::from_str::<Ready>(body).ok().map(HostMsg::Ready),
        "MINKGO_LOGIN" => {
            let l: LoginLine = serde_json::from_str(body).ok()?;
            match (l.login_url, l.error) {
                (Some(u), None) => Some(HostMsg::Login(u)),
                (None, Some(e)) if e == "rate_limited" => Some(HostMsg::LoginRateLimited),
                _ => None,
            }
        }
        "MINKGO_FATAL" => serde_json::from_str::<FatalLine>(body)
            .ok()
            .map(|f| HostMsg::Fatal(f.code)),
        _ => None,
    }
}

/// 登录链接必须指向本机该端口的 /auth/login，nonce 只含 base64url 字符——不满足就不导航
pub fn valid_login_url(url: &str, port: u16) -> bool {
    let prefix = format!("http://127.0.0.1:{port}/auth/login?nonce=");
    match url.strip_prefix(&prefix) {
        Some(nonce) => {
            (20..=128).contains(&nonce.len())
                && nonce
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        }
        None => false,
    }
}

pub fn valid_ready(r: &Ready) -> bool {
    r.v == PROTOCOL_VERSION
        && r.port > 0
        && valid_login_url(&r.login_url, r.port)
        && (r.mode == "running" || r.mode == "setup")
}

/// 写日志前打码：任何 `nonce=` 之后的值都换成 ***
pub fn redact(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(i) = rest.find("nonce=") {
        out.push_str(&rest[..i + 6]);
        out.push_str("***");
        rest = &rest[i + 6..];
        let end = rest
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .unwrap_or(rest.len());
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONCE: &str = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

    #[test]
    fn parses_ready() {
        let line = format!(
            r#"MINKGO_READY {{"v":1,"port":3737,"loginUrl":"http://127.0.0.1:3737/auth/login?nonce={NONCE}","mode":"running","readKeyFile":"/x/daemon.token"}}"#
        );
        let Some(HostMsg::Ready(r)) = parse_line(&line) else {
            panic!("not ready")
        };
        assert_eq!(r.port, 3737);
        assert!(valid_ready(&r));
    }

    #[test]
    fn rejects_bad_ready() {
        let mk = |v: u64, port: u16, url: &str, mode: &str| Ready {
            v,
            port,
            login_url: url.into(),
            mode: mode.into(),
            read_key_file: String::new(),
            version: None,
        };
        let ok = format!("http://127.0.0.1:3737/auth/login?nonce={NONCE}");
        assert!(valid_ready(&mk(1, 3737, &ok, "setup")));
        assert!(!valid_ready(&mk(2, 3737, &ok, "setup")), "协议版本不对");
        assert!(!valid_ready(&mk(1, 3738, &ok, "setup")), "端口不一致");
        assert!(!valid_ready(&mk(1, 3737, &ok, "evil")), "未知模式");
        assert!(!valid_login_url(
            &format!("http://localhost:3737/auth/login?nonce={NONCE}"),
            3737
        ));
        assert!(!valid_login_url(
            &format!("http://127.0.0.1:3737/auth/login?nonce={NONCE}&next=//evil.com"),
            3737
        ));
        assert!(!valid_login_url(
            "http://127.0.0.1:3737/auth/login?nonce=short",
            3737
        ));
        assert!(!valid_login_url(
            &format!("https://127.0.0.1:3737/auth/login?nonce={NONCE}"),
            3737
        ));
    }

    #[test]
    fn parses_login_and_fatal() {
        assert_eq!(
            parse_line(r#"MINKGO_LOGIN {"loginUrl":"u"}"#),
            Some(HostMsg::Login("u".into()))
        );
        assert_eq!(
            parse_line(r#"MINKGO_LOGIN {"error":"rate_limited","retryAfterMs":5}"#),
            Some(HostMsg::LoginRateLimited)
        );
        assert_eq!(parse_line(r#"MINKGO_LOGIN {"error":"other"}"#), None);
        assert_eq!(
            parse_line(r#"MINKGO_FATAL {"code":"port_in_use","port":3737}"#),
            Some(HostMsg::Fatal("port_in_use".into()))
        );
        assert_eq!(parse_line("[minkgo] Daemon 已启动"), None);
        assert_eq!(parse_line("MINKGO_READY {broken"), None);
        assert_eq!(parse_line("XMINKGO_READY {}"), None);
    }

    #[test]
    fn redacts_every_nonce() {
        let line = format!(
            r#"MINKGO_READY {{"loginUrl":"http://127.0.0.1:1/auth/login?nonce={NONCE}"}} 和 nonce={NONCE}x!"#
        );
        let r = redact(&line);
        assert!(!r.contains(NONCE));
        assert_eq!(r.matches("nonce=***").count(), 2);
        assert!(r.ends_with("nonce=***!"));
        assert_eq!(redact("普通日志"), "普通日志");
    }
}
