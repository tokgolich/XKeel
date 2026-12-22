use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

/// 策略 JSON 输入大小上限（1 MiB），防止异常输入导致内存耗尽。
pub const MAX_POLICY_JSON_BYTES: usize = 1024 * 1024;
/// 单个路径数组字段最大条目数。
pub const MAX_PATH_LIST_LEN: usize = 256;
/// 命令参数个数上限。
pub const MAX_ARGS_COUNT: usize = 4096;
/// Windows CreateProcessW 命令行最大 UTF-16 长度（含 NUL 上限为 32767，此处留 1 个终止符位置）。
pub const MAX_WIN32_CMDLINE_UTF16: usize = 32_766;
/// 环境变量条目数上限。
pub const MAX_ENV_ENTRIES: usize = 1024;
/// UTF-16 环境块大小上限（256K code units = 512 KiB）。
pub const MAX_ENV_BLOCK_UTF16: usize = 262_144;
/// 超时上限（24 小时，严格小于 u32::MAX 防止与 Win32 INFINITE 冲突）。
pub const MAX_TIMEOUT_MS: u64 = 86_400_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NetworkMode {
    None,
    Localhost,
    All,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawSandboxPolicy {
    pub mode: String,
    pub cwd: String,
    pub bin: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub writable_dirs: Vec<String>,
    #[serde(default)]
    pub denied_read_dirs: Vec<String>,
    #[serde(default)]
    pub denied_write_paths: Vec<String>,
    pub network: NetworkMode,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPolicy {
    pub cwd: String,
    pub bin: String,
    pub args: Vec<String>,
    pub command_line: String,
    pub env: Option<BTreeMap<String, String>>,
    pub env_block_utf16: Option<Vec<u16>>,
    pub writable_dirs: Vec<String>,
    pub denied_read_dirs: Vec<String>,
    pub denied_write_paths: Vec<String>,
    pub network: NetworkMode,
    pub timeout_ms: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerStatusOutput {
    pub ac_online: Option<bool>,
}

/// 将 Win32 `SYSTEM_POWER_STATUS.ACLineStatus` 映射为规范 JSON 值：`1 -> true`，`0 -> false`，其余（含 `255`）-> `null`。
#[cfg_attr(not(windows), allow(dead_code))]
pub fn map_ac_line_status(status: u8) -> Option<bool> {
    match status {
        1 => Some(true),
        0 => Some(false),
        _ => None,
    }
}

/// 序列化 `--power-status` 严格 JSON 输出。
#[cfg_attr(not(windows), allow(dead_code))]
pub fn format_power_status_json(ac_line_status: u8) -> String {
    let payload = PowerStatusOutput {
        ac_online: map_ac_line_status(ac_line_status),
    };
    serde_json::to_string(&payload).expect("PowerStatusOutput serialization is infallible")
}

/// 判断字符串是否含 ASCII 或 Unicode 控制字符（含 NUL / CR / LF / TAB 等）。
pub fn contains_control_char(s: &str) -> bool {
    s.chars().any(char::is_control)
}

/// 解析并规范化严格 Windows 绝对路径：
/// - 拒绝空路径、控制字符、Win32 设备命名空间（`\\.\` / `\\?\GLOBALROOT\` / `\\?\Volume{` 等）；
/// - 剥离合法的扩展长路径前缀 `\\?\C:\...` 与 `\\?\UNC\server\share...`；
/// - 仅接受盘符绝对路径（`C:\...`）或合法 UNC 路径（`\\server\share...`），拒绝相对路径、盘符相对路径（`C:foo`）与 POSIX 路径；
/// - 拒绝 `.` / `..` 路径穿越段与非盘符位置的 `:`（防 NTFS ADS 绕过）；
/// - 统一使用 `\` 分隔符，盘符字母大写，非根路径去掉尾部 `\`。
pub fn normalize_windows_abs_path(raw: &str, field_name: &str) -> Result<String, String> {
    if raw.is_empty() || raw.trim().is_empty() {
        return Err(format!("{field_name} must not be empty"));
    }
    if contains_control_char(raw) {
        return Err(format!("{field_name} contains control characters"));
    }
    if raw != raw.trim() {
        return Err(format!(
            "{field_name} must not have leading or trailing whitespace: {raw:?}"
        ));
    }

    // 显式拒绝 Win32 设备命名空间（\\.\... 或 //./...）
    if raw.starts_with(r"\\.\") || raw.starts_with("//./") || raw.starts_with(r"\\?\.\\") {
        return Err(format!(
            "{field_name} rejects Win32 device namespace path: {raw}"
        ));
    }

    // 剥离合法扩展长路径前缀，其他未知 \\?\... 一律拒绝
    let stripped: String = if let Some(rest) = strip_ascii_prefix_ignore_case(raw, r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if is_drive_abs_prefix(rest) {
            rest.to_string()
        } else {
            return Err(format!(
                "{field_name} rejects unsupported verbatim path prefix: {raw}"
            ));
        }
    } else if raw.starts_with("//?/") {
        return Err(format!(
            "{field_name} rejects malformed verbatim path prefix: {raw}"
        ));
    } else {
        raw.to_string()
    };

    // 将 / 统一为 \
    let unified = stripped.replace('/', r"\");

    if is_drive_abs_prefix(&unified) {
        let bytes = unified.as_bytes();
        let drive = (bytes[0] as char).to_ascii_uppercase();
        let tail = &unified[3..];
        let mut parts: Vec<&str> = Vec::new();
        for seg in tail.split('\\') {
            if seg.is_empty() {
                continue;
            }
            validate_windows_segment(seg, field_name, raw)?;
            parts.push(seg);
        }
        if parts.is_empty() {
            Ok(format!(r"{drive}:\"))
        } else {
            Ok(format!(r"{drive}:\{}", parts.join(r"\")))
        }
    } else if let Some(unc_rest) = unified.strip_prefix(r"\\") {
        // UNC 路径必须至少包含 \\server\share，且禁止开头多斜杠（\\\...）
        if unc_rest.starts_with('\\') {
            return Err(format!("{field_name} has invalid UNC prefix: {raw}"));
        }
        let mut raw_segs = unc_rest.split('\\').filter(|s| !s.is_empty());
        let server = raw_segs
            .next()
            .ok_or_else(|| format!("{field_name} UNC path missing server: {raw}"))?;
        let share = raw_segs
            .next()
            .ok_or_else(|| format!("{field_name} UNC path missing share: {raw}"))?;
        validate_windows_segment(server, field_name, raw)?;
        validate_windows_segment(share, field_name, raw)?;
        if server.starts_with('.') || share.starts_with('.') {
            return Err(format!(
                "{field_name} UNC server/share must not start with '.': {raw}"
            ));
        }
        let mut parts: Vec<&str> = vec![server, share];
        for seg in raw_segs {
            validate_windows_segment(seg, field_name, raw)?;
            parts.push(seg);
        }
        Ok(format!(r"\\{}", parts.join(r"\")))
    } else {
        Err(format!(
            "{field_name} must be an absolute Windows path (drive or UNC): {raw}"
        ))
    }
}

fn strip_ascii_prefix_ignore_case<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    if input.len() < prefix.len() || !input.is_char_boundary(prefix.len()) {
        return None;
    }
    let head = &input[..prefix.len()];
    if head.eq_ignore_ascii_case(prefix) {
        Some(&input[prefix.len()..])
    } else {
        None
    }
}

fn is_drive_abs_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

fn validate_windows_segment(seg: &str, field_name: &str, full: &str) -> Result<(), String> {
    if seg == "." || seg == ".." {
        return Err(format!(
            "{field_name} must not contain '.' or '..' traversal segments: {full}"
        ));
    }
    if seg.contains(':') {
        return Err(format!(
            "{field_name} must not contain ':' in path segments (NTFS ADS rejected): {full}"
        ));
    }
    if seg
        .chars()
        .any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return Err(format!(
            "{field_name} contains illegal Windows path characters: {full}"
        ));
    }
    Ok(())
}

/// 判定规范化后的 Windows 路径是否为文件系统根（`C:\` 或 `\\server\share`）。
pub fn is_windows_root(norm: &str) -> bool {
    let b = norm.as_bytes();
    if b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
        return true;
    }
    if let Some(rest) = norm.strip_prefix(r"\\") {
        let count = rest.split('\\').filter(|s| !s.is_empty()).count();
        return count <= 2;
    }
    false
}

/// 大小写不敏感路径相等比较（输入须已经 `normalize_windows_abs_path` 规范化）。
pub fn win_path_eq(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// 大小写不敏感判定 `child` 是否等于或位于 `parent` 目录内（严格按 `\` 段边界）。
pub fn win_path_is_same_or_inside(child: &str, parent: &str) -> bool {
    if win_path_eq(child, parent) {
        return true;
    }
    if child.len() <= parent.len() || !child.is_char_boundary(parent.len()) {
        return false;
    }
    if !child[..parent.len()].eq_ignore_ascii_case(parent) {
        return false;
    }
    if parent.ends_with('\\') {
        true
    } else {
        child.as_bytes()[parent.len()] == b'\\'
    }
}

/// 判定规范化路径是否命中 Windows 系统敏感目录（任一盘符下的 Windows / Program Files / ProgramData 或 Users 根）。
pub fn is_windows_protected_system_path(norm: &str) -> bool {
    let b = norm.as_bytes();
    if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' || b[2] != b'\\' {
        return false;
    }
    let rel = &norm[3..];
    if rel.is_empty() {
        return true;
    }
    let mut segs = rel.split('\\');
    let first = segs.next().unwrap_or("");
    let second = segs.next();
    if first.eq_ignore_ascii_case("Windows")
        || first.eq_ignore_ascii_case("Program Files")
        || first.eq_ignore_ascii_case("Program Files (x86)")
        || first.eq_ignore_ascii_case("ProgramData")
        || first.eq_ignore_ascii_case("System Volume Information")
        || first.eq_ignore_ascii_case("$Recycle.Bin")
    {
        return true;
    }
    // 禁止直接将 <Drive>:\Users 本身设为可写
    if first.eq_ignore_ascii_case("Users") && second.is_none() {
        return true;
    }
    false
}

/// 判定规范化路径的尾段或后缀是否属于受保护凭据目录（绝不允许以 `worktrees` / `project-caches` 例外放行）。
fn is_credential_denied_root(denied_root: &str) -> bool {
    let lower = denied_root.to_ascii_lowercase();
    let leaf = lower.rsplit('\\').next().unwrap_or("");
    if matches!(
        leaf,
        ".ssh"
            | ".aws"
            | ".gnupg"
            | ".kube"
            | ".netrc"
            | ".git-credentials"
            | ".npmrc"
            | ".password-store"
            | "keychains"
            | "keyrings"
            | "credentials"
            | "protect"
            | "github cli"
            | "gnupg"
    ) {
        return true;
    }
    lower.ends_with(r"\.config\gh")
        || lower.ends_with(r"\.config\gcloud")
        || lower.ends_with(r"\.docker\config.json")
        || lower.ends_with(r"\.claude\.credentials.json")
        || lower.ends_with(r"\microsoft\credentials")
        || lower.ends_with(r"\microsoft\protect")
}

/// 检查位于 `denied_root` 之下的 `candidate` 是否为合法的运行态例外子路径：
/// 1. 绝不允许对凭据目录（`.ssh` / `.aws` / `Credentials` 等）生效；
/// 2. 隔离项目缓存叶子：`candidate` 严格位于 `<dataDir>\project-caches\<projectId>\<tier>`（至少 3 层）；
/// 3. 本任务 Worktree：`candidate == cwd` 且位于 `<dataDir>\worktrees\<id>...`（支持默认 `.xkeel` 与自定义 `XKEEL_DATA_DIR`）。
fn is_allowed_runtime_subdir_under_denied(candidate: &str, denied_root: &str, cwd: &str) -> bool {
    if is_credential_denied_root(denied_root) {
        return false;
    }
    if !win_path_is_same_or_inside(candidate, denied_root) || win_path_eq(candidate, denied_root) {
        return false;
    }
    let rel_start = if denied_root.ends_with('\\') {
        denied_root.len()
    } else {
        denied_root.len() + 1
    };
    let rel = &candidate[rel_start..];
    let parts: Vec<&str> = rel.split('\\').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return false;
    }

    // 隔离项目缓存：<dataDir>\project-caches\<projectId>\<tier>
    if parts.len() >= 3 && parts[0].eq_ignore_ascii_case("project-caches") {
        return true;
    }

    // 本任务 Worktree 位于 <dataDir>\worktrees\<id>
    win_path_eq(candidate, cwd) && parts.len() >= 2 && parts[0].eq_ignore_ascii_case("worktrees")
}

/// 按 MSVC `CommandLineToArgvW` 规则严格转义单个参数（防空格、双引号、反斜杠注入）。
pub fn quote_msvc_arg(arg: &str) -> String {
    let needs_quotes = arg.is_empty()
        || arg
            .chars()
            .any(|c| matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0b' | '"'));
    if !needs_quotes {
        return arg.to_string();
    }

    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            // 双引号前的 k 个反斜杠翻倍并再加 1 个反斜杠转义双引号本身
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    // 结尾闭合双引号前的 k 个反斜杠必须翻倍
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

/// 按 MSVC `CommandLineToArgvW` 规则构造完整命令行。
pub fn build_msvc_command_line(bin: &str, args: &[String]) -> String {
    let mut line = quote_msvc_arg(bin);
    for arg in args {
        line.push(' ');
        line.push_str(&quote_msvc_arg(arg));
    }
    line
}

/// 判定是否为显式的 `cmd.exe /d /s /c <command>` Shell 调用形态。
fn is_cmd_exe_shell_invocation(bin: &str, args: &[String]) -> bool {
    let leaf = bin.rsplit('\\').next().unwrap_or(bin);
    if !leaf.eq_ignore_ascii_case("cmd.exe") {
        return false;
    }
    args.len() == 4
        && args[0].eq_ignore_ascii_case("/d")
        && args[1].eq_ignore_ascii_case("/s")
        && args[2].eq_ignore_ascii_case("/c")
}

/// 构造传给 `CreateProcessAsUserW` 的完整命令行：
/// - 普通程序严格使用 MSVC `CommandLineToArgvW` 转义规则（零参数注入）；
/// - 显式 `cmd.exe /d /s /c <command>` 使用 `cmd /s` 外层引号包裹并禁止 `\r`/`\n`/`\0`，
///   确保命令中带引号的路径与 `node -e "..."` 不被 MSVC `\"` 转义破坏。
pub fn build_process_command_line(bin: &str, args: &[String]) -> Result<String, String> {
    let cmdline = if is_cmd_exe_shell_invocation(bin, args) {
        let raw_cmd = &args[3];
        if raw_cmd.contains('\0') || raw_cmd.contains('\r') || raw_cmd.contains('\n') {
            return Err(
                "cmd.exe /d /s /c command must not contain NUL, CR, or LF characters".to_string(),
            );
        }
        format!("{} /d /s /c \"{raw_cmd}\"", quote_msvc_arg(bin))
    } else {
        build_msvc_command_line(bin, args)
    };

    let utf16_len = cmdline.encode_utf16().count();
    if utf16_len > MAX_WIN32_CMDLINE_UTF16 {
        return Err(format!(
            "command line exceeds Win32 limit ({utf16_len} > {MAX_WIN32_CMDLINE_UTF16} UTF-16 units)"
        ));
    }
    Ok(cmdline)
}

/// 构造 Windows `CREATE_UNICODE_ENVIRONMENT` 宽字符环境块（按键大小写不敏感排序去重，以双 `\0` 结尾）。
pub fn build_utf16_env_block(env: &BTreeMap<String, String>) -> Result<Vec<u16>, String> {
    if env.len() > MAX_ENV_ENTRIES {
        return Err(format!(
            "env exceeds maximum entry count ({} > {MAX_ENV_ENTRIES})",
            env.len()
        ));
    }

    // Windows 环境变量键名大小写不敏感：保留排序后的唯一条目
    let mut entries: Vec<(&str, &str)> = Vec::with_capacity(env.len());
    let mut seen_lower: HashSet<String> = HashSet::with_capacity(env.len());
    for (k, v) in env {
        if k.is_empty() || k.contains('=') || contains_control_char(k) {
            return Err(format!("invalid env key: {k:?}"));
        }
        if v.contains('\0') {
            return Err(format!("env value for {k:?} contains NUL character"));
        }
        let lower = k.to_ascii_lowercase();
        if !seen_lower.insert(lower) {
            return Err(format!("duplicate env key (case-insensitive): {k:?}"));
        }
        entries.push((k.as_str(), v.as_str()));
    }

    entries.sort_by(|a, b| {
        a.0.to_ascii_uppercase()
            .cmp(&b.0.to_ascii_uppercase())
            .then_with(|| a.0.cmp(b.0))
    });

    let mut block: Vec<u16> = Vec::new();
    for (k, v) in entries {
        block.extend(k.encode_utf16());
        block.push(b'=' as u16);
        block.extend(v.encode_utf16());
        block.push(0);
        if block.len() + 1 > MAX_ENV_BLOCK_UTF16 {
            return Err(format!(
                "env block exceeds maximum UTF-16 size ({MAX_ENV_BLOCK_UTF16})"
            ));
        }
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

fn dedup_paths_ci(paths: Vec<String>) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::with_capacity(paths.len());
    let mut out: Vec<String> = Vec::with_capacity(paths.len());
    for p in paths {
        if seen.insert(p.to_ascii_lowercase()) {
            out.push(p);
        }
    }
    out
}

/// 解析并强校验 JSON 策略文本，任何越界/注入/非法路径一律 fail-closed 返回错误。
pub fn parse_and_validate_policy(json_text: &str) -> Result<ValidatedPolicy, String> {
    if json_text.len() > MAX_POLICY_JSON_BYTES {
        return Err(format!(
            "policy JSON exceeds size limit ({} > {MAX_POLICY_JSON_BYTES} bytes)",
            json_text.len()
        ));
    }
    let raw: RawSandboxPolicy =
        serde_json::from_str(json_text).map_err(|e| format!("invalid policy JSON: {e}"))?;

    if raw.mode != "run" {
        return Err(format!(
            "unsupported policy mode: {:?} (expected \"run\")",
            raw.mode
        ));
    }

    let cwd = normalize_windows_abs_path(&raw.cwd, "cwd")?;
    if is_windows_root(&cwd) || is_windows_protected_system_path(&cwd) {
        return Err(format!("cwd must not be root or system directory: {cwd}"));
    }

    let bin = normalize_windows_abs_path(&raw.bin, "bin")?;
    if is_windows_root(&bin) {
        return Err(format!("bin must not be a filesystem root: {bin}"));
    }

    if raw.args.len() > MAX_ARGS_COUNT {
        return Err(format!(
            "args exceeds maximum count ({} > {MAX_ARGS_COUNT})",
            raw.args.len()
        ));
    }
    for (idx, arg) in raw.args.iter().enumerate() {
        if arg.contains('\0') {
            return Err(format!("args[{idx}] contains NUL character"));
        }
    }

    let timeout_ms = match raw.timeout_ms {
        None => None,
        Some(0) => return Err("timeoutMs must be >= 1".to_string()),
        Some(ms) if ms > MAX_TIMEOUT_MS => {
            return Err(format!(
                "timeoutMs exceeds maximum ({ms} > {MAX_TIMEOUT_MS})"
            ))
        }
        Some(ms) => Some(ms as u32),
    };

    if raw.writable_dirs.len() > MAX_PATH_LIST_LEN {
        return Err(format!(
            "writableDirs exceeds maximum length ({} > {MAX_PATH_LIST_LEN})",
            raw.writable_dirs.len()
        ));
    }
    if raw.denied_read_dirs.len() > MAX_PATH_LIST_LEN {
        return Err(format!(
            "deniedReadDirs exceeds maximum length ({} > {MAX_PATH_LIST_LEN})",
            raw.denied_read_dirs.len()
        ));
    }
    if raw.denied_write_paths.len() > MAX_PATH_LIST_LEN {
        return Err(format!(
            "deniedWritePaths exceeds maximum length ({} > {MAX_PATH_LIST_LEN})",
            raw.denied_write_paths.len()
        ));
    }

    let mut denied_read_dirs = Vec::with_capacity(raw.denied_read_dirs.len());
    for p in &raw.denied_read_dirs {
        denied_read_dirs.push(normalize_windows_abs_path(p, "deniedReadDirs")?);
    }
    let denied_read_dirs = dedup_paths_ci(denied_read_dirs);

    let mut denied_write_paths = Vec::with_capacity(raw.denied_write_paths.len());
    for p in &raw.denied_write_paths {
        denied_write_paths.push(normalize_windows_abs_path(p, "deniedWritePaths")?);
    }
    let denied_write_paths = dedup_paths_ci(denied_write_paths);

    let mut writable_dirs = Vec::with_capacity(raw.writable_dirs.len());
    for p in &raw.writable_dirs {
        let norm = normalize_windows_abs_path(p, "writableDirs")?;
        validate_writable_entry_against_denied(
            &norm,
            &cwd,
            &denied_read_dirs,
            &denied_write_paths,
        )?;
        writable_dirs.push(norm);
    }
    let writable_dirs = dedup_paths_ci(writable_dirs);

    // 即使 cwd 不在 writableDirs（只读轮次），也不得作为凭据目录的父目录（如 C:\Users\dev\AppData）
    for dr in &denied_read_dirs {
        if is_credential_denied_root(dr) && win_path_is_same_or_inside(dr, &cwd) {
            return Err(format!(
                "cwd {cwd} must not contain protected credential directory {dr}"
            ));
        }
    }

    let env_block_utf16 = match &raw.env {
        Some(map) => Some(build_utf16_env_block(map)?),
        None => None,
    };

    let command_line = build_process_command_line(&bin, &raw.args)?;

    Ok(ValidatedPolicy {
        cwd,
        bin,
        args: raw.args,
        command_line,
        env: raw.env,
        env_block_utf16,
        writable_dirs,
        denied_read_dirs,
        denied_write_paths,
        network: raw.network,
        timeout_ms,
    })
}

/// 校验单个规范化可写目录不越界、不与禁写/禁读目录冲突，且不得作为禁读目录的父目录（如 `AppData` / `.config`）。
pub fn validate_writable_entry_against_denied(
    norm: &str,
    cwd: &str,
    denied_read_dirs: &[String],
    denied_write_paths: &[String],
) -> Result<(), String> {
    if is_windows_root(norm) {
        return Err(format!(
            "writableDirs must not contain filesystem root: {norm}"
        ));
    }
    if is_windows_protected_system_path(norm) {
        return Err(format!(
            "writableDirs must not target Windows system directory: {norm}"
        ));
    }
    for dw in denied_write_paths {
        if win_path_is_same_or_inside(norm, dw) {
            return Err(format!(
                "writableDirs entry {norm} conflicts with deniedWritePaths {dw}"
            ));
        }
    }
    let is_cwd = win_path_eq(norm, cwd);
    for dr in denied_read_dirs {
        if win_path_eq(norm, dr) {
            return Err(format!(
                "writableDirs entry {norm} conflicts with deniedReadDirs {dr}"
            ));
        }
        if win_path_is_same_or_inside(norm, dr)
            && !is_allowed_runtime_subdir_under_denied(norm, dr, cwd)
        {
            return Err(format!(
                "writableDirs entry {norm} must not be inside deniedReadDirs {dr}"
            ));
        }
        // 禁止将任何 deniedReadDirs 的父目录（如 C:\Users\dev\AppData、C:\Users\dev\.config）设为可写；
        // 对 cwd 仅允许包含项目内非凭据额外禁读目录（由 win32.rs 回护），绝不允许包含凭据目录。
        if win_path_is_same_or_inside(dr, norm) && (!is_cwd || is_credential_denied_root(dr)) {
            return Err(format!(
                "writableDirs entry {norm} must not be a parent of deniedReadDirs {dr}"
            ));
        }
    }
    Ok(())
}

/// 校验运行期 canonicalize 后的真实目标路径在写标签操作前依然满足安全边界（防符号链接/挂载点/8.3 短路径 TOCTOU）。
#[cfg_attr(not(windows), allow(dead_code))]
pub fn validate_canonical_writable_target(
    canonical_raw: &str,
    canonical_cwd: &str,
    denied_read_dirs: &[String],
    denied_write_paths: &[String],
) -> Result<String, String> {
    let norm = normalize_windows_abs_path(canonical_raw, "canonicalWritableTarget")?;
    validate_writable_entry_against_denied(
        &norm,
        canonical_cwd,
        denied_read_dirs,
        denied_write_paths,
    )
    .map_err(|msg| format!("refusing to lower integrity: {msg}"))?;
    Ok(norm)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_policy_json() -> String {
        serde_json::json!({
            "mode": "run",
            "cwd": r"C:\repo\worktree",
            "bin": r"C:\Windows\System32\cmd.exe",
            "args": ["/d", "/s", "/c", "echo ok"],
            "env": {
                "PATH": r"C:\Windows\System32",
                "TEMP": r"C:\Users\dev\AppData\Local\Temp\xkeel-sbx-1"
            },
            "writableDirs": [
                r"\\?\C:\repo\worktree\",
                r"C:\Users\dev\AppData\Local\Temp\xkeel-sbx-1"
            ],
            "deniedReadDirs": [
                r"C:\Users\dev\.xkeel",
                r"C:\Users\dev\.ssh"
            ],
            "deniedWritePaths": [
                r"C:\Users\dev\.claude\settings.json"
            ],
            "network": "localhost",
            "timeoutMs": 60000
        })
        .to_string()
    }

    #[test]
    fn parses_valid_policy_and_normalizes_paths() {
        let validated = parse_and_validate_policy(&valid_policy_json()).expect("should parse");
        assert_eq!(validated.cwd, r"C:\repo\worktree");
        assert_eq!(validated.bin, r"C:\Windows\System32\cmd.exe");
        assert_eq!(
            validated.writable_dirs,
            vec![
                r"C:\repo\worktree".to_string(),
                r"C:\Users\dev\AppData\Local\Temp\xkeel-sbx-1".to_string(),
            ]
        );
        assert_eq!(validated.network, NetworkMode::Localhost);
        assert_eq!(validated.timeout_ms, Some(60_000));
        assert_eq!(
            validated.command_line,
            r#"C:\Windows\System32\cmd.exe /d /s /c "echo ok""#
        );
    }

    #[test]
    fn allows_worktree_and_project_cache_under_xkeel_runtime_dir() {
        let json = serde_json::json!({
            "mode": "run",
            "cwd": r"C:\Users\dev\.xkeel\worktrees\task-1",
            "bin": r"C:\Program Files\nodejs\node.exe",
            "args": ["-v"],
            "writableDirs": [
                r"C:\Users\dev\.xkeel\worktrees\task-1",
                r"C:\Users\dev\.xkeel\project-caches\proj-1\sandboxed",
                r"C:\Users\dev\AppData\Local\Temp\xkeel-sbx-1"
            ],
            "deniedReadDirs": [
                r"C:\Users\dev\.xkeel",
                r"C:\Users\dev\.ssh"
            ],
            "deniedWritePaths": [],
            "network": "none"
        })
        .to_string();
        let validated = parse_and_validate_policy(&json).expect("worktree & cache should pass");
        assert_eq!(validated.writable_dirs.len(), 3);
        assert_eq!(
            validated.command_line,
            r#""C:\Program Files\nodejs\node.exe" -v"#
        );

        // 自定义 XKEEL_DATA_DIR 下的 worktrees\<id> 作为 cwd 也应放行
        let custom_data_dir_json = serde_json::json!({
            "mode": "run",
            "cwd": r"D:\xkeel-runtime\worktrees\task-9",
            "bin": r"C:\Windows\System32\cmd.exe",
            "args": ["/d", "/s", "/c", "echo ok"],
            "writableDirs": [
                r"D:\xkeel-runtime\worktrees\task-9",
                r"D:\xkeel-runtime\project-caches\proj-2\sandboxed"
            ],
            "deniedReadDirs": [
                r"D:\xkeel-runtime",
                r"C:\Users\dev\.ssh"
            ],
            "deniedWritePaths": [],
            "network": "none"
        })
        .to_string();
        assert!(parse_and_validate_policy(&custom_data_dir_json).is_ok());

        // 凭据目录下伪造 project-caches 或 worktrees 必须一律拒绝
        for forged in [
            r"C:\Users\dev\.ssh\project-caches\proj-1\sandboxed",
            r"C:\Users\dev\.ssh\worktrees\task-1",
            r"C:\Users\dev\AppData\Roaming\Microsoft\Credentials\project-caches\p\sandboxed",
        ] {
            let forged_json = serde_json::json!({
                "mode": "run",
                "cwd": forged,
                "bin": r"C:\Windows\System32\cmd.exe",
                "args": [],
                "writableDirs": [forged],
                "deniedReadDirs": [
                    r"C:\Users\dev\.ssh",
                    r"C:\Users\dev\AppData\Roaming\Microsoft\Credentials"
                ],
                "deniedWritePaths": [],
                "network": "none"
            })
            .to_string();
            assert!(
                parse_and_validate_policy(&forged_json).is_err(),
                "expected forged credential subpath to be rejected: {forged}"
            );
        }
    }

    #[test]
    fn rejects_invalid_paths_traversal_devices_and_ads() {
        let bad_paths = [
            "",
            "   ",
            "relative\\path",
            ".\\wt",
            "..\\wt",
            "C:relative",
            "/unix/path",
            r"\drive-relative",
            r"C:\repo\..\Windows",
            r"C:\repo\.\wt",
            r"\\.\PhysicalDrive0",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1",
            r"\\?\Volume{1234}\foo",
            r"C:\repo\wt\file.txt:evil",
            "C:\\repo\\wt\nnewline",
            "C:\\repo\\wt\x00nul",
            r"\\serveronly",
            r"\\\too-many-slashes\share",
        ];
        for p in bad_paths {
            assert!(
                normalize_windows_abs_path(p, "test").is_err(),
                "expected path to be rejected: {p:?}"
            );
        }

        // 合法的 \\?\C:\ 与 \\?\UNC\ 应正常剥离并归一化
        assert_eq!(
            normalize_windows_abs_path(r"\\?\c:\Repo/Worktree/", "test").unwrap(),
            r"C:\Repo\Worktree"
        );
        assert_eq!(
            normalize_windows_abs_path(r"\\?\UNC\filesrv\share\proj\", "test").unwrap(),
            r"\\filesrv\share\proj"
        );
    }

    #[test]
    fn rejects_forbidden_writable_dirs_and_out_of_bounds_params() {
        // 系统目录、根目录、凭据目录及其子目录均不可写
        for bad_writable in [
            r"C:\",
            r"C:\Windows",
            r"C:\Windows\System32",
            r"C:\Program Files",
            r"C:\Program Files (x86)\Foo",
            r"C:\ProgramData",
            r"C:\Users",
            r"C:\Users\dev\.ssh",
            r"C:\Users\dev\.SSH\subdir",
            r"C:\Users\dev\.xkeel",
            r"C:\Users\dev\.xkeel\backups",
            r"C:\Users\dev\.xkeel\project-caches\proj-1",
            r"C:\Users\dev\.claude\settings.json",
            r"C:\Users\dev\.claude\settings.json\sub",
            // 禁止将任何 deniedReadDirs 的父目录（如 AppData / AppData\Roaming / .config）降级为 Low Integrity
            r"C:\Users\dev",
            r"C:\Users\dev\AppData",
            r"C:\Users\dev\AppData\Roaming",
            r"C:\Users\dev\.config",
        ] {
            let json = serde_json::json!({
                "mode": "run",
                "cwd": r"C:\repo\worktree",
                "bin": r"C:\Windows\System32\cmd.exe",
                "args": [],
                "writableDirs": [bad_writable],
                "deniedReadDirs": [
                    r"C:\Users\dev\.xkeel",
                    r"C:\Users\dev\.ssh",
                    r"C:\Users\dev\.config\gh",
                    r"C:\Users\dev\AppData\Roaming\Microsoft\Credentials"
                ],
                "deniedWritePaths": [r"C:\Users\dev\.claude\settings.json"],
                "network": "none"
            })
            .to_string();
            assert!(
                parse_and_validate_policy(&json).is_err(),
                "expected writableDirs={bad_writable} to be rejected"
            );
        }

        // 空 bin、相对 bin、非法 mode、越界 timeout、未知字段均被拒绝
        let invalid_payloads = [
            serde_json::json!({
                "mode": "exec",
                "cwd": r"C:\repo\wt",
                "bin": r"C:\Windows\System32\cmd.exe",
                "args": [],
                "writableDirs": [],
                "deniedReadDirs": [],
                "deniedWritePaths": [],
                "network": "none"
            }),
            serde_json::json!({
                "mode": "run",
                "cwd": r"C:\repo\wt",
                "bin": "",
                "args": [],
                "writableDirs": [],
                "deniedReadDirs": [],
                "deniedWritePaths": [],
                "network": "none"
            }),
            serde_json::json!({
                "mode": "run",
                "cwd": r"C:\repo\wt",
                "bin": "cmd.exe",
                "args": [],
                "writableDirs": [],
                "deniedReadDirs": [],
                "deniedWritePaths": [],
                "network": "none"
            }),
            serde_json::json!({
                "mode": "run",
                "cwd": r"C:\repo\wt",
                "bin": r"C:\Windows\System32\cmd.exe",
                "args": [],
                "writableDirs": [],
                "deniedReadDirs": [],
                "deniedWritePaths": [],
                "network": "none",
                "timeoutMs": 0
            }),
            serde_json::json!({
                "mode": "run",
                "cwd": r"C:\repo\wt",
                "bin": r"C:\Windows\System32\cmd.exe",
                "args": [],
                "writableDirs": [],
                "deniedReadDirs": [],
                "deniedWritePaths": [],
                "network": "none",
                "timeoutMs": MAX_TIMEOUT_MS + 1
            }),
            serde_json::json!({
                "mode": "run",
                "cwd": r"C:\repo\wt",
                "bin": r"C:\Windows\System32\cmd.exe",
                "args": ["bad\u{0000}arg"],
                "writableDirs": [],
                "deniedReadDirs": [],
                "deniedWritePaths": [],
                "network": "none"
            }),
            serde_json::json!({
                "mode": "run",
                "cwd": r"C:\repo\wt",
                "bin": r"C:\Windows\System32\cmd.exe",
                "args": ["/d", "/s", "/c", "echo a\necho b"],
                "writableDirs": [],
                "deniedReadDirs": [],
                "deniedWritePaths": [],
                "network": "none"
            }),
            serde_json::json!({
                "mode": "run",
                "cwd": r"C:\repo\wt",
                "bin": r"C:\Windows\System32\cmd.exe",
                "args": [],
                "writableDirs": [],
                "deniedReadDirs": [],
                "deniedWritePaths": [],
                "network": "none",
                "unknownField": true
            }),
        ];
        for payload in invalid_payloads {
            assert!(
                parse_and_validate_policy(&payload.to_string()).is_err(),
                "expected invalid payload to fail: {payload}"
            );
        }
    }

    #[test]
    fn quotes_msvc_arguments_against_injection() {
        assert_eq!(quote_msvc_arg("simple"), "simple");
        assert_eq!(quote_msvc_arg(""), r#""""#);
        assert_eq!(quote_msvc_arg("hello world"), r#""hello world""#);
        assert_eq!(quote_msvc_arg(r#"a"b"#), r#""a\"b""#);
        // 结尾反斜杠翻倍，防止转义闭合引号导致参数吞并注入
        assert_eq!(
            quote_msvc_arg(r"C:\Program Files\"),
            r#""C:\Program Files\\""#
        );
        assert_eq!(quote_msvc_arg(r#"a\"b"#), r#""a\\\"b""#);
        assert_eq!(quote_msvc_arg(r#"a\\"b"#), r#""a\\\\\"b""#);
        assert_eq!(quote_msvc_arg(r"C:\path\no-space\"), r"C:\path\no-space\");
        assert_eq!(quote_msvc_arg(r#"a\b "c\d\" e\"#), r#""a\b \"c\d\\\" e\\""#);

        let full = build_msvc_command_line(
            r"C:\Program Files\nodejs\node.exe",
            &[
                "-e".to_string(),
                r#"console.log("hello \"world\"") & calc.exe"#.to_string(),
                r"C:\dir with space\".to_string(),
            ],
        );
        assert_eq!(
            full,
            r#""C:\Program Files\nodejs\node.exe" -e "console.log(\"hello \\\"world\\\"\") & calc.exe" "C:\dir with space\\""#
        );
    }

    #[test]
    fn builds_sorted_utf16_environment_block_and_rejects_bad_entries() {
        let mut env = BTreeMap::new();
        env.insert("z_var".to_string(), "1".to_string());
        env.insert("A_VAR".to_string(), "hello".to_string());
        let block = build_utf16_env_block(&env).expect("env block");
        let expected: Vec<u16> = "A_VAR=hello\0z_var=1\0\0".encode_utf16().collect();
        assert_eq!(block, expected);

        let mut dup = BTreeMap::new();
        dup.insert("PATH".to_string(), "a".to_string());
        dup.insert("Path".to_string(), "b".to_string());
        assert!(build_utf16_env_block(&dup).is_err());

        let mut bad_key = BTreeMap::new();
        bad_key.insert("A=B".to_string(), "1".to_string());
        assert!(build_utf16_env_block(&bad_key).is_err());

        let mut bad_val = BTreeMap::new();
        bad_val.insert("OK".to_string(), "val\0nul".to_string());
        assert!(build_utf16_env_block(&bad_val).is_err());
    }

    #[test]
    fn maps_power_status_json_strictly() {
        assert_eq!(format_power_status_json(1), r#"{"acOnline":true}"#);
        assert_eq!(format_power_status_json(0), r#"{"acOnline":false}"#);
        assert_eq!(format_power_status_json(255), r#"{"acOnline":null}"#);
        assert_eq!(format_power_status_json(42), r#"{"acOnline":null}"#);
    }

    #[test]
    fn validates_canonical_writable_target_against_symlink_escape() {
        let policy = parse_and_validate_policy(&valid_policy_json()).expect("policy");
        assert!(validate_canonical_writable_target(
            r"\\?\C:\repo\worktree",
            &policy.cwd,
            &policy.denied_read_dirs,
            &policy.denied_write_paths,
        )
        .is_ok());
        for bad in [
            r"\\?\C:\Windows\System32",
            r"\\?\C:\Users\dev\.ssh",
            r"\\?\C:\Users\dev\.claude\settings.json",
            r"\\?\C:\Users\dev",
        ] {
            assert!(
                validate_canonical_writable_target(
                    bad,
                    &policy.cwd,
                    &policy.denied_read_dirs,
                    &policy.denied_write_paths,
                )
                .is_err(),
                "expected canonical target to be rejected: {bad}"
            );
        }
    }
}
