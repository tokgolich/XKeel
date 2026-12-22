mod policy;
mod win32;

use std::env;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read};
use std::path::PathBuf;

use policy::{parse_and_validate_policy, MAX_POLICY_JSON_BYTES};
use win32::{get_power_status_json, run_sandboxed, run_sleep_guard, SandboxExecError};

const USAGE: &str = "\
xkeel-win-sandbox — XKeel Windows 原生沙箱与电源辅助程序

用法：
  xkeel-win-sandbox --version
  xkeel-win-sandbox --run-policy <policy-json-file>
  xkeel-win-sandbox --run-policy-stdin
  xkeel-win-sandbox --sleep-guard --watch-pid <pid>
  xkeel-win-sandbox --power-status";

#[derive(Debug, Clone, PartialEq, Eq)]
enum CliAction {
    Version,
    Help,
    RunPolicyFile(PathBuf),
    RunPolicyStdin,
    SleepGuard { watch_pid: u32 },
    PowerStatus,
}

fn parse_pid(raw: &str) -> Result<u32, String> {
    let pid: u32 = raw
        .trim()
        .parse()
        .map_err(|_| format!("invalid --watch-pid value: {raw:?}"))?;
    if pid == 0 {
        return Err("--watch-pid must be > 0".to_string());
    }
    Ok(pid)
}

fn parse_cli<I>(args: I) -> Result<CliAction, String>
where
    I: IntoIterator<Item = OsString>,
{
    let raw_args: Vec<OsString> = args.into_iter().collect();
    if raw_args.is_empty() {
        return Err("missing command flag (expected --version, --run-policy, --run-policy-stdin, --sleep-guard, or --power-status)".to_string());
    }

    let mut strs: Vec<String> = Vec::with_capacity(raw_args.len());
    for a in raw_args {
        let s = a
            .into_string()
            .map_err(|_| "arguments must be valid UTF-8".to_string())?;
        if s.contains('\0') {
            return Err("arguments must not contain NUL characters".to_string());
        }
        strs.push(s);
    }

    if strs.len() == 1 {
        if let Some(val) = strs[0].strip_prefix("--run-policy=") {
            if val.is_empty() {
                return Err("--run-policy= requires a non-empty policy file path".to_string());
            }
            return Ok(CliAction::RunPolicyFile(PathBuf::from(val)));
        }
        return match strs[0].as_str() {
            "--version" | "-V" => Ok(CliAction::Version),
            "--help" | "-h" => Ok(CliAction::Help),
            "--run-policy-stdin" => Ok(CliAction::RunPolicyStdin),
            "--power-status" => Ok(CliAction::PowerStatus),
            "--run-policy" => Err("--run-policy requires a <policy-json-file> path".to_string()),
            "--sleep-guard" => Err("--sleep-guard requires --watch-pid <pid>".to_string()),
            other => Err(format!("unknown or incomplete argument: {other}")),
        };
    }

    // --run-policy <file>
    if strs[0] == "--run-policy" {
        if strs.len() != 2 || strs[1].is_empty() || strs[1].starts_with('-') {
            return Err("--run-policy requires exactly one policy file path".to_string());
        }
        return Ok(CliAction::RunPolicyFile(PathBuf::from(&strs[1])));
    }

    // --sleep-guard --watch-pid <pid>（支持 --watch-pid=<pid> 与任意先后顺序）
    let mut is_sleep_guard = false;
    let mut watch_pid: Option<u32> = None;
    let mut idx = 0usize;
    while idx < strs.len() {
        let arg = strs[idx].as_str();
        if arg == "--sleep-guard" {
            if is_sleep_guard {
                return Err("duplicate --sleep-guard flag".to_string());
            }
            is_sleep_guard = true;
            idx += 1;
        } else if arg == "--watch-pid" {
            if watch_pid.is_some() {
                return Err("duplicate --watch-pid flag".to_string());
            }
            let next = strs
                .get(idx + 1)
                .ok_or_else(|| "--watch-pid requires a numeric PID".to_string())?;
            watch_pid = Some(parse_pid(next)?);
            idx += 2;
        } else if let Some(val) = arg.strip_prefix("--watch-pid=") {
            if watch_pid.is_some() {
                return Err("duplicate --watch-pid flag".to_string());
            }
            watch_pid = Some(parse_pid(val)?);
            idx += 1;
        } else {
            return Err(format!("unexpected argument: {arg}"));
        }
    }

    if is_sleep_guard {
        let pid =
            watch_pid.ok_or_else(|| "--sleep-guard requires --watch-pid <pid>".to_string())?;
        return Ok(CliAction::SleepGuard { watch_pid: pid });
    }

    Err(format!("invalid arguments: {}", strs.join(" ")))
}

fn read_bounded_utf8<R: Read>(mut reader: R, source_label: &str) -> Result<String, String> {
    let mut buf = Vec::new();
    let limit = (MAX_POLICY_JSON_BYTES as u64) + 1;
    reader
        .by_ref()
        .take(limit)
        .read_to_end(&mut buf)
        .map_err(|e| format!("failed to read {source_label}: {e}"))?;
    if buf.len() > MAX_POLICY_JSON_BYTES {
        return Err(format!(
            "{source_label} exceeds size limit ({MAX_POLICY_JSON_BYTES} bytes)"
        ));
    }
    String::from_utf8(buf).map_err(|e| format!("{source_label} is not valid UTF-8: {e}"))
}

fn execute_action(action: CliAction) -> Result<u32, SandboxExecError> {
    match action {
        CliAction::Version => {
            println!("xkeel-win-sandbox {}", env!("CARGO_PKG_VERSION"));
            Ok(0)
        }
        CliAction::Help => {
            println!("{USAGE}");
            Ok(0)
        }
        CliAction::RunPolicyFile(path) => {
            let file = File::open(&path).map_err(|e| {
                SandboxExecError::Error(format!(
                    "failed to open policy file {}: {e}",
                    path.display()
                ))
            })?;
            let json = read_bounded_utf8(file, &path.display().to_string())
                .map_err(SandboxExecError::Error)?;
            let validated = parse_and_validate_policy(&json).map_err(SandboxExecError::Denied)?;
            run_sandboxed(&validated)
        }
        CliAction::RunPolicyStdin => {
            let json =
                read_bounded_utf8(io::stdin().lock(), "stdin").map_err(SandboxExecError::Error)?;
            let validated = parse_and_validate_policy(&json).map_err(SandboxExecError::Denied)?;
            run_sandboxed(&validated)
        }
        CliAction::SleepGuard { watch_pid } => run_sleep_guard(watch_pid),
        CliAction::PowerStatus => {
            let json = get_power_status_json()?;
            println!("{json}");
            Ok(0)
        }
    }
}

fn main() {
    let action = match parse_cli(env::args_os().skip(1)) {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("[xkeel-win-sandbox] error: {msg}");
            std::process::exit(2);
        }
    };

    match execute_action(action) {
        Ok(code) => std::process::exit(code as i32),
        Err(err) => {
            eprintln!("{}", err.diagnostic_line());
            let code = match err {
                SandboxExecError::Denied(_) => 126,
                SandboxExecError::Error(_) => 1,
            };
            std::process::exit(code);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os_args(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_all_valid_cli_subcommands() {
        assert_eq!(parse_cli(os_args(&["--version"])), Ok(CliAction::Version));
        assert_eq!(parse_cli(os_args(&["-V"])), Ok(CliAction::Version));
        assert_eq!(parse_cli(os_args(&["--help"])), Ok(CliAction::Help));
        assert_eq!(
            parse_cli(os_args(&["--run-policy-stdin"])),
            Ok(CliAction::RunPolicyStdin)
        );
        assert_eq!(
            parse_cli(os_args(&["--power-status"])),
            Ok(CliAction::PowerStatus)
        );
        assert_eq!(
            parse_cli(os_args(&["--run-policy", r"C:\Temp\policy.json"])),
            Ok(CliAction::RunPolicyFile(PathBuf::from(
                r"C:\Temp\policy.json"
            )))
        );
        assert_eq!(
            parse_cli(os_args(&[r"--run-policy=C:\Temp\policy.json"])),
            Ok(CliAction::RunPolicyFile(PathBuf::from(
                r"C:\Temp\policy.json"
            )))
        );
        assert_eq!(
            parse_cli(os_args(&["--sleep-guard", "--watch-pid", "4321"])),
            Ok(CliAction::SleepGuard { watch_pid: 4321 })
        );
        assert_eq!(
            parse_cli(os_args(&["--watch-pid=9876", "--sleep-guard"])),
            Ok(CliAction::SleepGuard { watch_pid: 9876 })
        );
    }

    #[test]
    fn rejects_invalid_or_missing_cli_arguments() {
        for bad in [
            &[][..],
            &["--unknown"],
            &["--run-policy"],
            &["--run-policy", "--other"],
            &["--run-policy", "a.json", "extra"],
            &["--sleep-guard"],
            &["--sleep-guard", "--watch-pid"],
            &["--sleep-guard", "--watch-pid", "0"],
            &["--sleep-guard", "--watch-pid", "abc"],
            &["--sleep-guard", "--watch-pid", "-5"],
            &["--watch-pid", "123"],
            &["--power-status", "--extra"],
            &["--version", "--extra"],
        ] {
            assert!(
                parse_cli(os_args(bad)).is_err(),
                "expected CLI args to be rejected: {bad:?}"
            );
        }
    }

    #[test]
    fn enforces_policy_size_limit_on_reader() {
        let oversized = vec![b'a'; MAX_POLICY_JSON_BYTES + 10];
        let err = read_bounded_utf8(oversized.as_slice(), "test-input")
            .expect_err("oversized input must fail");
        assert!(err.contains("exceeds size limit"));
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_runtime_actions_fail_closed_without_panic() {
        assert!(matches!(
            execute_action(CliAction::PowerStatus),
            Err(SandboxExecError::Error(_))
        ));
        assert!(matches!(
            execute_action(CliAction::SleepGuard { watch_pid: 1234 }),
            Err(SandboxExecError::Error(_))
        ));
    }
}
