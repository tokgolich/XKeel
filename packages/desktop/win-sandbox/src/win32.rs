use crate::policy::ValidatedPolicy;

/// 沙箱策略/权限拒绝或超时退出的约定错误类型。
#[derive(Debug)]
pub enum SandboxExecError {
    Denied(String),
    Error(String),
}

impl SandboxExecError {
    pub fn diagnostic_line(&self) -> String {
        match self {
            Self::Denied(msg) => format!("[xkeel-win-sandbox] denied: {msg}"),
            Self::Error(msg) => format!("[xkeel-win-sandbox] error: {msg}"),
        }
    }
}

#[cfg(not(windows))]
pub fn run_sandboxed(_policy: &ValidatedPolicy) -> Result<u32, SandboxExecError> {
    Err(SandboxExecError::Error(
        "--run-policy is only supported on Windows hosts".to_string(),
    ))
}

#[cfg(not(windows))]
pub fn run_sleep_guard(_watch_pid: u32) -> Result<u32, SandboxExecError> {
    Err(SandboxExecError::Error(
        "--sleep-guard is only supported on Windows hosts".to_string(),
    ))
}

#[cfg(not(windows))]
pub fn get_power_status_json() -> Result<String, SandboxExecError> {
    Err(SandboxExecError::Error(
        "--power-status is only supported on Windows hosts".to_string(),
    ))
}

#[cfg(windows)]
mod imp {
    use super::SandboxExecError;
    use crate::policy::{
        build_utf16_env_block, format_power_status_json, validate_canonical_writable_target,
        win_path_eq, win_path_is_same_or_inside, ValidatedPolicy,
    };
    use std::collections::BTreeMap;
    use std::ffi::c_void;
    use std::mem;
    use std::path::Path;
    use std::ptr;

    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_SUCCESS, FALSE, GENERIC_ALL, GENERIC_EXECUTE,
        GENERIC_READ, GENERIC_WRITE, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, TRUE, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSidToSidW, GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW,
        EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, SE_FILE_OBJECT, TRUSTEE_IS_SID,
        TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        AddMandatoryAce, CreateRestrictedToken, GetLengthSid, GetTokenInformation, InitializeAcl,
        SetTokenInformation, TokenDefaultDacl, TokenIntegrityLevel, TokenUser, ACL, ACL_REVISION,
        CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, DISABLE_MAX_PRIVILEGE,
        LABEL_SECURITY_INFORMATION, OBJECT_INHERIT_ACE, PSECURITY_DESCRIPTOR, PSID,
        SID_AND_ATTRIBUTES, SYSTEM_MANDATORY_LABEL_ACE, TOKEN_ADJUST_DEFAULT,
        TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE,
        TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Power::{
        GetSystemPowerStatus, SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
        SYSTEM_POWER_STATUS,
    };
    use windows_sys::Win32::System::SystemServices::{
        SE_GROUP_INTEGRITY, SYSTEM_MANDATORY_LABEL_NO_READ_UP, SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken,
        ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        CREATE_UNICODE_ENVIRONMENT, INFINITE, PROCESS_INFORMATION, PROCESS_SYNCHRONIZE,
        STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    const LOW_INTEGRITY_SID: &str = "S-1-16-4096";
    const MEDIUM_INTEGRITY_SID: &str = "S-1-16-8192";
    const BUILTIN_ADMINISTRATORS_SID: &str = "S-1-5-32-544";
    const LOCAL_SYSTEM_SID: &str = "S-1-5-18";
    /// 标准 DELETE 访问权限位（与 GENERIC_READ/WRITE/EXECUTE 组合授予可写目录的 Modify 权限）。
    const ACCESS_DELETE: u32 = 0x0001_0000;
    const TIMEOUT_EXIT_CODE: u32 = 124;

    struct OwnedHandle(HANDLE);

    impl OwnedHandle {
        fn new(handle: HANDLE) -> Option<Self> {
            if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                None
            } else {
                Some(Self(handle))
            }
        }

        fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = ptr::null_mut();
            }
        }
    }

    struct LocalAllocGuard(HLOCAL);

    impl LocalAllocGuard {
        fn new(ptr_val: HLOCAL) -> Option<Self> {
            if ptr_val.is_null() {
                None
            } else {
                Some(Self(ptr_val))
            }
        }

        fn raw(&self) -> *mut c_void {
            self.0
        }
    }

    impl Drop for LocalAllocGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0);
                }
                self.0 = ptr::null_mut();
            }
        }
    }

    struct SleepExecutionStateGuard;

    impl Drop for SleepExecutionStateGuard {
        fn drop(&mut self) {
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS);
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn last_error() -> u32 {
        unsafe { GetLastError() }
    }

    fn string_to_sid(sid_str: &str) -> Result<LocalAllocGuard, SandboxExecError> {
        let wide = to_wide_null(sid_str);
        let mut sid: PSID = ptr::null_mut();
        let ok = unsafe { ConvertStringSidToSidW(wide.as_ptr(), &mut sid) };
        if ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "ConvertStringSidToSidW({sid_str}) failed (win32 error {})",
                last_error()
            )));
        }
        LocalAllocGuard::new(sid).ok_or_else(|| {
            SandboxExecError::Error(format!("ConvertStringSidToSidW({sid_str}) returned null"))
        })
    }

    /// 读取当前进程令牌所属用户的 SID 字节缓冲区（内存保持在返回 Vec 内，指针有效）。
    fn query_token_user_sid(token: HANDLE) -> Result<Vec<usize>, SandboxExecError> {
        let mut needed: u32 = 0;
        unsafe {
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 {
            return Err(SandboxExecError::Error(format!(
                "GetTokenInformation(TokenUser) size query failed (win32 error {})",
                last_error()
            )));
        }
        let words = (needed as usize).div_ceil(mem::size_of::<usize>());
        let mut buf = vec![0usize; words];
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buf.as_mut_ptr().cast::<c_void>(),
                needed,
                &mut needed,
            )
        };
        if ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "GetTokenInformation(TokenUser) failed (win32 error {})",
                last_error()
            )));
        }
        Ok(buf)
    }

    fn token_user_sid_ptr(buf: &[usize]) -> PSID {
        let user = unsafe { &*(buf.as_ptr().cast::<TOKEN_USER>()) };
        user.User.Sid
    }

    /// 创建绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 且严禁 BREAKAWAY 的 Job Object。
    fn create_sandbox_job() -> Result<OwnedHandle, SandboxExecError> {
        let raw_job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        let job = OwnedHandle::new(raw_job).ok_or_else(|| {
            SandboxExecError::Error(format!(
                "CreateJobObjectW failed (win32 error {})",
                last_error()
            ))
        })?;

        let mut limit_info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { mem::zeroed() };
        limit_info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        let ok = unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectExtendedLimitInformation,
                (&limit_info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "SetInformationJobObject(KILL_ON_JOB_CLOSE) failed (win32 error {})",
                last_error()
            )));
        }
        Ok(job)
    }

    /// 创建剥离特权与 Administrators SID、重置 Default DACL 并降级为 Low Integrity（`S-1-16-4096`）的受限令牌。
    fn create_low_integrity_restricted_token() -> Result<(OwnedHandle, Vec<usize>), SandboxExecError>
    {
        let mut raw_current: HANDLE = ptr::null_mut();
        let access = TOKEN_DUPLICATE
            | TOKEN_ASSIGN_PRIMARY
            | TOKEN_QUERY
            | TOKEN_ADJUST_DEFAULT
            | TOKEN_ADJUST_SESSIONID;
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut raw_current) };
        if ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "OpenProcessToken failed (win32 error {})",
                last_error()
            )));
        }
        let current_token = OwnedHandle::new(raw_current).ok_or_else(|| {
            SandboxExecError::Error("OpenProcessToken returned null handle".to_string())
        })?;

        let user_buf = query_token_user_sid(current_token.raw())?;
        let user_sid = token_user_sid_ptr(&user_buf);
        let admin_sid = string_to_sid(BUILTIN_ADMINISTRATORS_SID)?;
        let disable_sids = [SID_AND_ATTRIBUTES {
            Sid: admin_sid.raw(),
            Attributes: 0,
        }];

        let mut raw_restricted: HANDLE = ptr::null_mut();
        let ok = unsafe {
            CreateRestrictedToken(
                current_token.raw(),
                DISABLE_MAX_PRIVILEGE,
                disable_sids.len() as u32,
                disable_sids.as_ptr(),
                0,
                ptr::null(),
                0,
                ptr::null(),
                &mut raw_restricted,
            )
        };
        if ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "CreateRestrictedToken failed (win32 error {})",
                last_error()
            )));
        }
        let restricted = OwnedHandle::new(raw_restricted).ok_or_else(|| {
            SandboxExecError::Error("CreateRestrictedToken returned null handle".to_string())
        })?;

        // 将受限令牌 Default DACL 重置为仅当前用户 SID 与 SYSTEM，
        // 避免在提权管理员 Runner 上禁用 Administrators SID 后子进程无法访问自身新建内核对象。
        let system_sid = string_to_sid(LOCAL_SYSTEM_SID)?;
        let entries = [
            EXPLICIT_ACCESS_W {
                grfAccessPermissions: GENERIC_ALL,
                grfAccessMode: GRANT_ACCESS,
                grfInheritance: 0,
                Trustee: TRUSTEE_W {
                    pMultipleTrustee: ptr::null_mut(),
                    MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                    TrusteeForm: TRUSTEE_IS_SID,
                    TrusteeType: TRUSTEE_IS_USER,
                    ptstrName: user_sid.cast::<u16>(),
                },
            },
            EXPLICIT_ACCESS_W {
                grfAccessPermissions: GENERIC_ALL,
                grfAccessMode: GRANT_ACCESS,
                grfInheritance: 0,
                Trustee: TRUSTEE_W {
                    pMultipleTrustee: ptr::null_mut(),
                    MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                    TrusteeForm: TRUSTEE_IS_SID,
                    TrusteeType: TRUSTEE_IS_USER,
                    ptstrName: system_sid.raw().cast::<u16>(),
                },
            },
        ];
        let mut raw_dacl: *mut ACL = ptr::null_mut();
        let dacl_err = unsafe {
            SetEntriesInAclW(
                entries.len() as u32,
                entries.as_ptr(),
                ptr::null(),
                &mut raw_dacl,
            )
        };
        if dacl_err != ERROR_SUCCESS {
            return Err(SandboxExecError::Error(format!(
                "SetEntriesInAclW(TokenDefaultDacl) failed (win32 error {dacl_err})"
            )));
        }
        let _dacl_guard = LocalAllocGuard::new(raw_dacl.cast::<c_void>()).ok_or_else(|| {
            SandboxExecError::Error("SetEntriesInAclW returned null ACL".to_string())
        })?;
        let token_dacl = TOKEN_DEFAULT_DACL {
            DefaultDacl: raw_dacl,
        };
        let ok = unsafe {
            SetTokenInformation(
                restricted.raw(),
                TokenDefaultDacl,
                (&token_dacl as *const TOKEN_DEFAULT_DACL).cast::<c_void>(),
                mem::size_of::<TOKEN_DEFAULT_DACL>() as u32,
            )
        };
        if ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "SetTokenInformation(TokenDefaultDacl) failed (win32 error {})",
                last_error()
            )));
        }

        // 将令牌完整性级别降为 Low Integrity（S-1-16-4096）
        let low_sid = string_to_sid(LOW_INTEGRITY_SID)?;
        let sid_len = unsafe { GetLengthSid(low_sid.raw()) } as usize;
        let header_size = mem::size_of::<TOKEN_MANDATORY_LABEL>();
        let total_len = header_size + sid_len;
        let mut tml_buf = vec![0usize; total_len.div_ceil(mem::size_of::<usize>())];
        let base_ptr = tml_buf.as_mut_ptr().cast::<u8>();
        let sid_dst = unsafe { base_ptr.add(header_size) };
        unsafe {
            ptr::copy_nonoverlapping(low_sid.raw().cast::<u8>(), sid_dst, sid_len);
            let tml = TOKEN_MANDATORY_LABEL {
                Label: SID_AND_ATTRIBUTES {
                    Sid: sid_dst.cast::<c_void>(),
                    Attributes: SE_GROUP_INTEGRITY as u32,
                },
            };
            ptr::write(base_ptr.cast::<TOKEN_MANDATORY_LABEL>(), tml);
        }

        let ok = unsafe {
            SetTokenInformation(
                restricted.raw(),
                TokenIntegrityLevel,
                base_ptr.cast::<c_void>(),
                total_len as u32,
            )
        };
        if ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "SetTokenInformation(TokenIntegrityLevel=Low) failed (win32 error {})",
                last_error()
            )));
        }

        Ok((restricted, user_buf))
    }

    /// 对指定路径施加显式 Mandatory Integrity Label（仅使用 LABEL_SECURITY_INFORMATION，普通用户无需 SeSecurityPrivilege 即可生效且显式 ACE 优先于父目录继承）。
    fn apply_mandatory_label(
        target_path: &str,
        sid_str: &str,
        mandatory_policy: u32,
    ) -> Result<(), SandboxExecError> {
        let is_dir = Path::new(target_path).is_dir();
        let sid = string_to_sid(sid_str)?;
        let sid_len = unsafe { GetLengthSid(sid.raw()) } as usize;
        let raw_size = mem::size_of::<ACL>() + mem::size_of::<SYSTEM_MANDATORY_LABEL_ACE>()
            - mem::size_of::<u32>()
            + sid_len;
        let acl_size = (raw_size + 7) & !7;
        let mut acl_buf = vec![0u64; acl_size / 8];
        let acl_ptr = acl_buf.as_mut_ptr().cast::<ACL>();

        let init_ok = unsafe { InitializeAcl(acl_ptr, acl_size as u32, ACL_REVISION) };
        if init_ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "InitializeAcl failed for {target_path} (win32 error {})",
                last_error()
            )));
        }

        let ace_flags = if is_dir {
            OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
        } else {
            0
        };
        let ace_ok = unsafe {
            AddMandatoryAce(
                acl_ptr,
                ACL_REVISION,
                ace_flags,
                mandatory_policy,
                sid.raw(),
            )
        };
        if ace_ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "AddMandatoryAce failed for {target_path} (win32 error {})",
                last_error()
            )));
        }

        let wide_path = to_wide_null(target_path);
        let status = unsafe {
            SetNamedSecurityInfoW(
                wide_path.as_ptr(),
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
                acl_ptr.cast_const(),
            )
        };
        if status != ERROR_SUCCESS {
            return Err(SandboxExecError::Error(format!(
                "SetNamedSecurityInfoW(LABEL) failed for {target_path} (win32 error {status})"
            )));
        }
        Ok(())
    }

    /// 确保当前用户自身 SID 对已授权的 `writableDirs` 具备显式 Modify 权限，
    /// 解决管理员创建的目录（仅 BUILTIN\Administrators 可写）在剥离 Administrators SID 后无法写入的问题。
    fn ensure_user_write_dacl(target_path: &str, user_sid: PSID) -> Result<(), SandboxExecError> {
        let is_dir = Path::new(target_path).is_dir();
        let wide_path = to_wide_null(target_path);
        let mut old_dacl: *mut ACL = ptr::null_mut();
        let mut raw_sd: PSECURITY_DESCRIPTOR = ptr::null_mut();

        let status = unsafe {
            GetNamedSecurityInfoW(
                wide_path.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut old_dacl,
                ptr::null_mut(),
                &mut raw_sd,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(SandboxExecError::Error(format!(
                "GetNamedSecurityInfoW(DACL) failed for {target_path} (win32 error {status})"
            )));
        }
        let _sd_guard = LocalAllocGuard::new(raw_sd);

        let access_mask = GENERIC_READ | GENERIC_WRITE | GENERIC_EXECUTE | ACCESS_DELETE;
        let inheritance = if is_dir {
            OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
        } else {
            0
        };
        let entry = EXPLICIT_ACCESS_W {
            grfAccessPermissions: access_mask,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: inheritance,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: ptr::null_mut(),
                MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_USER,
                ptstrName: user_sid.cast::<u16>(),
            },
        };
        let mut new_dacl: *mut ACL = ptr::null_mut();
        let acl_status =
            unsafe { SetEntriesInAclW(1, &entry, old_dacl.cast_const(), &mut new_dacl) };
        if acl_status != ERROR_SUCCESS {
            return Err(SandboxExecError::Error(format!(
                "SetEntriesInAclW(DACL) failed for {target_path} (win32 error {acl_status})"
            )));
        }
        let _new_dacl_guard = LocalAllocGuard::new(new_dacl.cast::<c_void>());

        let set_status = unsafe {
            SetNamedSecurityInfoW(
                wide_path.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                new_dacl.cast_const(),
                ptr::null(),
            )
        };
        if set_status != ERROR_SUCCESS {
            return Err(SandboxExecError::Error(format!(
                "SetNamedSecurityInfoW(DACL) failed for {target_path} (win32 error {set_status})"
            )));
        }
        Ok(())
    }

    /// 仅对明确列入 `writableDirs` 且通过真实路径二次校验的已存在目录施加 Low Integrity 与当前用户写权限，
    /// 并对落在 `writableDirs` 内部的 `deniedWritePaths` / `deniedReadDirs` 显式回护为受保护的 Medium Integrity。
    fn prepare_writable_labels(
        policy: &ValidatedPolicy,
        user_sid: PSID,
    ) -> Result<(), SandboxExecError> {
        let mut applied_writable: Vec<String> = Vec::new();
        for dir in &policy.writable_dirs {
            let path_obj = Path::new(dir);
            if !path_obj.exists() {
                // 若 cwd 被列入 writableDirs 但不存在，严格 fail-closed；其余可选缓存目录不存在时跳过
                if win_path_eq(dir, &policy.cwd) {
                    return Err(SandboxExecError::Error(format!(
                        "cwd does not exist: {dir}"
                    )));
                }
                continue;
            }
            let canon = std::fs::canonicalize(path_obj).map_err(|e| {
                SandboxExecError::Error(format!("failed to canonicalize writableDir {dir}: {e}"))
            })?;
            let canon_str = canon.to_str().ok_or_else(|| {
                SandboxExecError::Error(format!(
                    "writableDir canonical path is not valid UTF-8: {dir}"
                ))
            })?;
            let safe_target = validate_canonical_writable_target(canon_str, policy)
                .map_err(SandboxExecError::Denied)?;

            ensure_user_write_dacl(&safe_target, user_sid)?;
            apply_mandatory_label(
                &safe_target,
                LOW_INTEGRITY_SID,
                SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
            )?;
            applied_writable.push(safe_target);
        }

        // 若某些 deniedWritePaths 位于已降级为 Low Integrity 的 writableDirs 内部，
        // 显式以 Medium Integrity 锁定（显式 Mandatory Label ACE 优先于父目录继承）。
        for dw in &policy.denied_write_paths {
            let inside_writable = applied_writable
                .iter()
                .any(|w| win_path_is_same_or_inside(dw, w) && !win_path_eq(dw, w));
            if inside_writable && Path::new(dw).exists() {
                apply_mandatory_label(
                    dw,
                    MEDIUM_INTEGRITY_SID,
                    SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
                )?;
            }
        }

        // 若某些 deniedReadDirs 位于已降级为 Low Integrity 的 writableDirs 内部（且非 cwd 自身），
        // 显式以 Medium Integrity (NO_WRITE_UP | NO_READ_UP) 锁定。
        for dr in &policy.denied_read_dirs {
            if win_path_eq(dr, &policy.cwd) {
                continue;
            }
            let inside_writable = applied_writable
                .iter()
                .any(|w| win_path_is_same_or_inside(dr, w) && !win_path_eq(dr, w));
            if inside_writable && Path::new(dr).exists() {
                apply_mandatory_label(
                    dr,
                    MEDIUM_INTEGRITY_SID,
                    SYSTEM_MANDATORY_LABEL_NO_WRITE_UP | SYSTEM_MANDATORY_LABEL_NO_READ_UP,
                )?;
            }
        }

        Ok(())
    }

    fn valid_std_handle(which: u32) -> HANDLE {
        let h = unsafe { GetStdHandle(which) };
        if h == INVALID_HANDLE_VALUE {
            ptr::null_mut()
        } else {
            h
        }
    }

    fn resolve_env_block(policy: &ValidatedPolicy) -> Result<Vec<u16>, SandboxExecError> {
        if let Some(block) = &policy.env_block_utf16 {
            return Ok(block.clone());
        }
        let current_env: BTreeMap<String, String> = std::env::vars().collect();
        build_utf16_env_block(&current_env).map_err(SandboxExecError::Error)
    }

    pub fn run_sandboxed(policy: &ValidatedPolicy) -> Result<u32, SandboxExecError> {
        if !Path::new(&policy.cwd).is_dir() {
            return Err(SandboxExecError::Error(format!(
                "cwd directory does not exist: {}",
                policy.cwd
            )));
        }

        let job = create_sandbox_job()?;
        let (restricted_token, user_buf) = create_low_integrity_restricted_token()?;
        let user_sid = token_user_sid_ptr(&user_buf);
        prepare_writable_labels(policy, user_sid)?;

        let bin_wide = to_wide_null(&policy.bin);
        let mut cmdline_wide = to_wide_null(&policy.command_line);
        let cwd_wide = to_wide_null(&policy.cwd);
        let env_block = resolve_env_block(policy)?;

        let mut startup_info: STARTUPINFOW = unsafe { mem::zeroed() };
        startup_info.cb = mem::size_of::<STARTUPINFOW>() as u32;
        startup_info.dwFlags = STARTF_USESTDHANDLES;
        startup_info.hStdInput = valid_std_handle(STD_INPUT_HANDLE);
        startup_info.hStdOutput = valid_std_handle(STD_OUTPUT_HANDLE);
        startup_info.hStdError = valid_std_handle(STD_ERROR_HANDLE);

        let mut proc_info: PROCESS_INFORMATION = unsafe { mem::zeroed() };
        let creation_flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;

        let created = unsafe {
            CreateProcessAsUserW(
                restricted_token.raw(),
                bin_wide.as_ptr(),
                cmdline_wide.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                TRUE,
                creation_flags,
                env_block.as_ptr().cast::<c_void>(),
                cwd_wide.as_ptr(),
                &startup_info,
                &mut proc_info,
            )
        };
        if created == FALSE {
            let code = last_error();
            return Err(SandboxExecError::Error(format!(
                "CreateProcessAsUserW failed for {} (win32 error {code})",
                policy.bin
            )));
        }

        let proc_handle = OwnedHandle::new(proc_info.hProcess).ok_or_else(|| {
            SandboxExecError::Error("CreateProcessAsUserW returned null process handle".to_string())
        })?;
        let thread_handle = OwnedHandle::new(proc_info.hThread).ok_or_else(|| {
            unsafe {
                TerminateProcess(proc_handle.raw(), 1);
            }
            SandboxExecError::Error("CreateProcessAsUserW returned null thread handle".to_string())
        })?;

        // 在主线程仍处于 CREATE_SUSPENDED 时立即绑定 Job Object，彻底消除竞态窗口
        let assigned = unsafe { AssignProcessToJobObject(job.raw(), proc_handle.raw()) };
        if assigned == FALSE {
            let code = last_error();
            unsafe {
                TerminateProcess(proc_handle.raw(), 1);
            }
            return Err(SandboxExecError::Error(format!(
                "AssignProcessToJobObject failed (win32 error {code}); suspended process terminated"
            )));
        }

        let prev_suspend = unsafe { ResumeThread(thread_handle.raw()) };
        if prev_suspend == u32::MAX {
            let code = last_error();
            unsafe {
                TerminateJobObject(job.raw(), 1);
            }
            return Err(SandboxExecError::Error(format!(
                "ResumeThread failed (win32 error {code}); job terminated"
            )));
        }
        drop(thread_handle);
        drop(restricted_token);

        let wait_ms = policy.timeout_ms.unwrap_or(INFINITE);
        let wait_res = unsafe { WaitForSingleObject(proc_handle.raw(), wait_ms) };
        match wait_res {
            WAIT_OBJECT_0 => {
                let mut exit_code: u32 = 1;
                let got = unsafe { GetExitCodeProcess(proc_handle.raw(), &mut exit_code) };
                // 关闭 Job Object 句柄以触发 KILL_ON_JOB_CLOSE，清空任何残留后台孙进程
                drop(job);
                if got == FALSE {
                    return Err(SandboxExecError::Error(format!(
                        "GetExitCodeProcess failed (win32 error {})",
                        last_error()
                    )));
                }
                Ok(exit_code)
            }
            WAIT_TIMEOUT => {
                unsafe {
                    TerminateJobObject(job.raw(), TIMEOUT_EXIT_CODE);
                }
                drop(job);
                unsafe {
                    WaitForSingleObject(proc_handle.raw(), 2_000);
                }
                eprintln!(
                    "[xkeel-win-sandbox] error: process timed out after {}ms; terminated job tree",
                    wait_ms
                );
                Ok(TIMEOUT_EXIT_CODE)
            }
            other => {
                let code = last_error();
                unsafe {
                    TerminateJobObject(job.raw(), 1);
                }
                drop(job);
                Err(SandboxExecError::Error(format!(
                    "WaitForSingleObject returned {other:#x} (win32 error {code}); job terminated"
                )))
            }
        }
    }

    pub fn run_sleep_guard(watch_pid: u32) -> Result<u32, SandboxExecError> {
        if watch_pid == 0 {
            return Err(SandboxExecError::Error(
                "--watch-pid must be > 0".to_string(),
            ));
        }
        let raw_parent = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, FALSE, watch_pid) };
        let parent = OwnedHandle::new(raw_parent).ok_or_else(|| {
            SandboxExecError::Error(format!(
                "OpenProcess(SYNCHRONIZE, pid={watch_pid}) failed (win32 error {})",
                last_error()
            ))
        })?;

        let prev = unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
        if prev == 0 {
            return Err(SandboxExecError::Error(
                "SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) failed".to_string(),
            ));
        }
        let _guard = SleepExecutionStateGuard;

        let wait_res = unsafe { WaitForSingleObject(parent.raw(), INFINITE) };
        if wait_res != WAIT_OBJECT_0 {
            return Err(SandboxExecError::Error(format!(
                "WaitForSingleObject(pid={watch_pid}) failed with {wait_res:#x} (win32 error {})",
                last_error()
            )));
        }
        Ok(0)
    }

    pub fn get_power_status_json() -> Result<String, SandboxExecError> {
        let mut status: SYSTEM_POWER_STATUS = unsafe { mem::zeroed() };
        let ok = unsafe { GetSystemPowerStatus(&mut status) };
        if ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "GetSystemPowerStatus failed (win32 error {})",
                last_error()
            )));
        }
        Ok(format_power_status_json(status.ACLineStatus))
    }
}

#[cfg(windows)]
pub use imp::{get_power_status_json, run_sandboxed, run_sleep_guard};
