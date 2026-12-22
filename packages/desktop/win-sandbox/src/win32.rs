#[cfg(not(windows))]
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
        format_power_status_json, is_windows_protected_system_path, is_windows_root,
        normalize_windows_abs_path, validate_canonical_writable_target, win_path_eq,
        win_path_is_same_or_inside, ValidatedPolicy,
    };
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
        AclSizeInformation, AddMandatoryAce, CreateRestrictedToken, EqualSid, GetAce,
        GetAclInformation, GetLengthSid, GetTokenInformation, InitializeAcl, IsValidSid,
        SetTokenInformation, TokenDefaultDacl, TokenIntegrityLevel, TokenUser, ACE_HEADER, ACL,
        ACL_REVISION, ACL_SIZE_INFORMATION, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION,
        DISABLE_MAX_PRIVILEGE, INHERITED_ACE, LABEL_SECURITY_INFORMATION, OBJECT_INHERIT_ACE,
        PSECURITY_DESCRIPTOR, PSID, SID_AND_ATTRIBUTES, SYSTEM_MANDATORY_LABEL_ACE,
        TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DEFAULT_DACL,
        TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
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
        SE_GROUP_INTEGRITY, SYSTEM_MANDATORY_LABEL_ACE_TYPE, SYSTEM_MANDATORY_LABEL_NO_READ_UP,
        SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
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

    enum RestoreLabelSpec {
        /// 原路径无显式/继承 Mandatory Integrity Label（Windows 隐式 Medium）：退出时显式恢复为标准 Medium + NO_WRITE_UP。
        MediumDefault,
        /// 原路径带有非 Low 的 Mandatory Integrity Label（如继承自 `.xkeel` 的 Medium + NO_READ_UP 或 High）：按原 SID 与策略掩码还原。
        Custom { sid_words: Vec<u32>, policy: u32 },
    }

    enum CurrentMandatoryLabel {
        Low,
        Other(RestoreLabelSpec),
    }

    struct RestoreLabelEntry {
        path: String,
        spec: RestoreLabelSpec,
    }

    /// RAII 守卫：沙箱子进程退出且 Job Object 关闭后自动将本次临时降级为 Low Integrity 的路径恢复原完整性级别，
    /// 避免临时授权目录（如 `extraWritePaths` / `worktree`）永久残留 Low Integrity 导致后续只读轮次可写。
    struct IntegrityLabelRestoreGuard {
        entries: Vec<RestoreLabelEntry>,
    }

    impl IntegrityLabelRestoreGuard {
        fn new() -> Self {
            Self {
                entries: Vec::new(),
            }
        }

        fn push(&mut self, path: String, spec: RestoreLabelSpec) {
            if !self.entries.iter().any(|e| win_path_eq(&e.path, &path)) {
                self.entries.push(RestoreLabelEntry { path, spec });
            }
        }
    }

    impl Drop for IntegrityLabelRestoreGuard {
        fn drop(&mut self) {
            // 按路径长度升序（先父后子）恢复，避免父目录继承传播覆盖子目录原本更严的显式标签。
            self.entries.sort_by_key(|e| e.path.len());
            for entry in &mut self.entries {
                if !Path::new(&entry.path).exists() {
                    continue;
                }
                let res = match &mut entry.spec {
                    RestoreLabelSpec::MediumDefault => apply_mandatory_label(
                        &entry.path,
                        MEDIUM_INTEGRITY_SID,
                        SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
                    ),
                    RestoreLabelSpec::Custom { sid_words, policy } => {
                        let sid_ptr: PSID = sid_words.as_mut_ptr().cast::<c_void>();
                        apply_mandatory_label_with_sid(&entry.path, sid_ptr, *policy)
                    }
                };
                if let Err(err) = res {
                    let detail = match err {
                        SandboxExecError::Denied(msg) | SandboxExecError::Error(msg) => msg,
                    };
                    eprintln!(
                        "[xkeel-win-sandbox] warning: failed to restore integrity label for {}: {detail}",
                        entry.path
                    );
                }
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
    fn apply_mandatory_label_with_sid(
        target_path: &str,
        sid: PSID,
        mandatory_policy: u32,
    ) -> Result<(), SandboxExecError> {
        let is_dir = Path::new(target_path).is_dir();
        let sid_len = unsafe { GetLengthSid(sid) } as usize;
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
        let ace_ok =
            unsafe { AddMandatoryAce(acl_ptr, ACL_REVISION, ace_flags, mandatory_policy, sid) };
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

    fn apply_mandatory_label(
        target_path: &str,
        sid_str: &str,
        mandatory_policy: u32,
    ) -> Result<(), SandboxExecError> {
        let sid = string_to_sid(sid_str)?;
        apply_mandatory_label_with_sid(target_path, sid.raw(), mandatory_policy)
    }

    /// 在将可写目标临时降级为 Low Integrity 之前查询其现有 Mandatory Integrity Label：
    /// - 若当前生效标签已是 `LOW_INTEGRITY_SID`，返回 `Ok(None)`（原即为 Low，退出时无需改动）；
    /// - 若无显式/继承标签（Windows 隐式 Medium），返回 `Ok(Some(RestoreLabelSpec::MediumDefault))`；
    /// - 若存在其他非 Low 标签（如继承自 `.xkeel` 的 Medium + NO_READ_UP 或 High），保存其原 SID 与策略掩码供退出还原。
    fn query_mandatory_label_restore_target(
        target_path: &str,
        low_sid: PSID,
    ) -> Result<Option<RestoreLabelSpec>, SandboxExecError> {
        let wide_path = to_wide_null(target_path);
        let mut raw_sacl: *mut ACL = ptr::null_mut();
        let mut raw_sd: PSECURITY_DESCRIPTOR = ptr::null_mut();

        let status = unsafe {
            GetNamedSecurityInfoW(
                wide_path.as_ptr(),
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                &mut raw_sacl,
                &mut raw_sd,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(SandboxExecError::Error(format!(
                "GetNamedSecurityInfoW(LABEL) failed for {target_path} (win32 error {status})"
            )));
        }
        let _sd_guard = LocalAllocGuard::new(raw_sd);

        if raw_sacl.is_null() {
            return Ok(Some(RestoreLabelSpec::MediumDefault));
        }

        let mut size_info: ACL_SIZE_INFORMATION = unsafe { mem::zeroed() };
        let info_ok = unsafe {
            GetAclInformation(
                raw_sacl.cast_const(),
                ptr::from_mut(&mut size_info).cast::<c_void>(),
                mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        };
        if info_ok == FALSE {
            return Err(SandboxExecError::Error(format!(
                "GetAclInformation(LABEL) failed for {target_path} (win32 error {})",
                last_error()
            )));
        }

        let min_ace_size = mem::size_of::<SYSTEM_MANDATORY_LABEL_ACE>();
        let sid_offset = min_ace_size - mem::size_of::<u32>();
        let mut explicit_label: Option<CurrentMandatoryLabel> = None;
        let mut inherited_label: Option<CurrentMandatoryLabel> = None;

        for idx in 0..size_info.AceCount {
            let mut ace_ptr: *mut c_void = ptr::null_mut();
            let ace_ok = unsafe { GetAce(raw_sacl.cast_const(), idx, &mut ace_ptr) };
            if ace_ok == FALSE || ace_ptr.is_null() {
                continue;
            }
            let header = unsafe { &*(ace_ptr.cast::<ACE_HEADER>()) };
            if u32::from(header.AceType) != SYSTEM_MANDATORY_LABEL_ACE_TYPE {
                continue;
            }
            let ace_size = usize::from(header.AceSize);
            if ace_size < min_ace_size {
                continue;
            }
            let label_ace = ace_ptr.cast::<SYSTEM_MANDATORY_LABEL_ACE>();
            let mask = unsafe { (*label_ace).Mask };
            let sid_ptr: PSID =
                unsafe { ptr::addr_of_mut!((*label_ace).SidStart).cast::<c_void>() };
            if unsafe { IsValidSid(sid_ptr) } == FALSE {
                continue;
            }
            let sid_len = unsafe { GetLengthSid(sid_ptr) } as usize;
            if sid_len == 0 || sid_offset.saturating_add(sid_len) > ace_size {
                continue;
            }

            let label = if unsafe { EqualSid(sid_ptr, low_sid) != FALSE } {
                CurrentMandatoryLabel::Low
            } else {
                let words = sid_len.div_ceil(mem::size_of::<u32>());
                let mut sid_words = vec![0u32; words];
                unsafe {
                    ptr::copy_nonoverlapping(
                        sid_ptr.cast::<u8>(),
                        sid_words.as_mut_ptr().cast::<u8>(),
                        sid_len,
                    );
                }
                CurrentMandatoryLabel::Other(RestoreLabelSpec::Custom {
                    sid_words,
                    policy: mask,
                })
            };

            let is_explicit = (u32::from(header.AceFlags) & INHERITED_ACE) == 0;
            if is_explicit {
                explicit_label = Some(label);
                break;
            }
            if inherited_label.is_none() {
                inherited_label = Some(label);
            }
        }

        match explicit_label.or(inherited_label) {
            None => Ok(Some(RestoreLabelSpec::MediumDefault)),
            Some(CurrentMandatoryLabel::Low) => Ok(None),
            Some(CurrentMandatoryLabel::Other(spec)) => Ok(Some(spec)),
        }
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

    /// 将已存在的 Windows 路径解析为真实规范路径（展开 8.3 短路径、符号链接与目录 junction），不存在时返回 None。
    fn canonicalize_existing_win_path(
        raw: &str,
        field_name: &str,
    ) -> Result<Option<String>, SandboxExecError> {
        let path_obj = Path::new(raw);
        if !path_obj.exists() {
            return Ok(None);
        }
        let canon = std::fs::canonicalize(path_obj).map_err(|e| {
            SandboxExecError::Error(format!("failed to canonicalize {field_name} {raw}: {e}"))
        })?;
        let canon_str = canon.to_str().ok_or_else(|| {
            SandboxExecError::Error(format!(
                "{field_name} canonical path is not valid UTF-8: {raw}"
            ))
        })?;
        let norm =
            normalize_windows_abs_path(canon_str, field_name).map_err(SandboxExecError::Denied)?;
        Ok(Some(norm))
    }

    /// 严格三段式完整性标签编排（统一基于 canonicalize 后的真实路径，彻底消除 8.3 短路径与 junction 绕过）：
    /// 1. 先对所有已存在且非根/非系统/非 cwd 的 `deniedReadDirs` 施加 `MEDIUM + (NO_WRITE_UP | NO_READ_UP)`，
    ///    阻断 Low Integrity 进程读取 `~/.xkeel` / `~/.ssh` 等凭据与运行态目录（Medium/High 宿主进程不受影响）；
    /// 2. 再对通过二次安全校验的已存在 `writableDirs` 施加当前用户 Modify DACL 与显式 `LOW + NO_WRITE_UP`
    ///    （显式 ACE 优先于父目录继承，确保 `.xkeel\worktrees\<id>` 与隔离缓存可写；若只读 `cwd` 位于禁读运行态目录下，
    ///    显式回置为 `MEDIUM + NO_WRITE_UP` 以保证只读可用且不可写）；
    /// 3. 最后对落在任意 `applied_writable` 内部的 `deniedWritePaths` / `deniedReadDirs` 显式回护为 Medium Integrity。
    fn prepare_writable_labels(
        policy: &ValidatedPolicy,
        user_sid: PSID,
        restore_guard: &mut IntegrityLabelRestoreGuard,
    ) -> Result<(), SandboxExecError> {
        let canon_cwd = canonicalize_existing_win_path(&policy.cwd, "cwd")?.ok_or_else(|| {
            SandboxExecError::Error(format!("cwd directory does not exist: {}", policy.cwd))
        })?;

        let mut all_denied_read: Vec<String> = policy.denied_read_dirs.clone();
        let mut existing_denied_read: Vec<String> = Vec::new();
        for dr in &policy.denied_read_dirs {
            if let Some(canon_dr) = canonicalize_existing_win_path(dr, "deniedReadDirs")? {
                if !all_denied_read.iter().any(|p| win_path_eq(p, &canon_dr)) {
                    all_denied_read.push(canon_dr.clone());
                }
                if !existing_denied_read
                    .iter()
                    .any(|p| win_path_eq(p, &canon_dr))
                {
                    existing_denied_read.push(canon_dr);
                }
            }
        }

        let mut all_denied_write: Vec<String> = policy.denied_write_paths.clone();
        let mut existing_denied_write: Vec<String> = Vec::new();
        for dw in &policy.denied_write_paths {
            if let Some(canon_dw) = canonicalize_existing_win_path(dw, "deniedWritePaths")? {
                if !all_denied_write.iter().any(|p| win_path_eq(p, &canon_dw)) {
                    all_denied_write.push(canon_dw.clone());
                }
                if !existing_denied_write
                    .iter()
                    .any(|p| win_path_eq(p, &canon_dw))
                {
                    existing_denied_write.push(canon_dw);
                }
            }
        }

        // 第 1 步：对所有已存在的外部 deniedReadDirs 施加 MEDIUM + NO_WRITE_UP | NO_READ_UP
        for canon_dr in &existing_denied_read {
            if is_windows_root(canon_dr)
                || is_windows_protected_system_path(canon_dr)
                || win_path_eq(canon_dr, &canon_cwd)
            {
                continue;
            }
            apply_mandatory_label(
                canon_dr,
                MEDIUM_INTEGRITY_SID,
                SYSTEM_MANDATORY_LABEL_NO_WRITE_UP | SYSTEM_MANDATORY_LABEL_NO_READ_UP,
            )?;
        }

        // 第 2a 步：先收集全部已存在且通过真实路径二次校验的去重 writableDirs
        let mut writable_targets: Vec<String> = Vec::new();
        for dir in &policy.writable_dirs {
            let Some(canon_dir) = canonicalize_existing_win_path(dir, "writableDirs")? else {
                // 若 cwd 被列入 writableDirs 但不存在，严格 fail-closed；其余可选缓存目录不存在时跳过
                if win_path_eq(dir, &policy.cwd) {
                    return Err(SandboxExecError::Error(format!(
                        "cwd does not exist: {dir}"
                    )));
                }
                continue;
            };
            let safe_target = validate_canonical_writable_target(
                &canon_dir,
                &canon_cwd,
                &all_denied_read,
                &all_denied_write,
            )
            .map_err(SandboxExecError::Denied)?;

            if !writable_targets
                .iter()
                .any(|w| win_path_eq(w, &safe_target))
            {
                writable_targets.push(safe_target);
            }
        }

        // 第 2b 步：在修改任意目录完整性标签之前先快照当前标签，避免父目录降级后的继承传播误判子目录原本即为 Low
        let low_sid = string_to_sid(LOW_INTEGRITY_SID)?;
        let mut planned_restores: Vec<(String, Option<RestoreLabelSpec>)> =
            Vec::with_capacity(writable_targets.len());
        for target in writable_targets {
            let restore_spec = query_mandatory_label_restore_target(&target, low_sid.raw())?;
            planned_restores.push((target, restore_spec));
        }

        // 第 2c 步：对已校验的 writableDirs 施加当前用户写 DACL 与显式 LOW + NO_WRITE_UP，并立即登记 RAII 恢复守卫
        let mut applied_writable: Vec<String> = Vec::with_capacity(planned_restores.len());
        for (safe_target, restore_spec) in planned_restores {
            ensure_user_write_dacl(&safe_target, user_sid)?;
            apply_mandatory_label_with_sid(
                &safe_target,
                low_sid.raw(),
                SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
            )?;
            if let Some(spec) = restore_spec {
                restore_guard.push(safe_target.clone(), spec);
            }
            applied_writable.push(safe_target);
        }

        // 若 cwd 为只读（不在 applied_writable 中）且位于已施加 NO_READ_UP 的运行态禁读目录之下（如 .xkeel\worktrees\<id>），
        // 显式赋予 MEDIUM + NO_WRITE_UP（不含 NO_READ_UP），保证只读轮次可读但不可写。
        let cwd_is_writable = applied_writable.iter().any(|w| win_path_eq(w, &canon_cwd));
        if !cwd_is_writable
            && existing_denied_read.iter().any(|dr| {
                win_path_is_same_or_inside(&canon_cwd, dr) && !win_path_eq(&canon_cwd, dr)
            })
        {
            apply_mandatory_label(
                &canon_cwd,
                MEDIUM_INTEGRITY_SID,
                SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
            )?;
        }

        // 第 3 步：回护落在已降级为 Low Integrity 的 writableDirs 内部的 deniedWritePaths 与 deniedReadDirs
        for canon_dw in &existing_denied_write {
            let inside_writable = applied_writable
                .iter()
                .any(|w| win_path_is_same_or_inside(canon_dw, w) && !win_path_eq(canon_dw, w));
            if inside_writable {
                apply_mandatory_label(
                    canon_dw,
                    MEDIUM_INTEGRITY_SID,
                    SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
                )?;
            }
        }

        for canon_dr in &existing_denied_read {
            if win_path_eq(canon_dr, &canon_cwd) {
                continue;
            }
            let inside_writable = applied_writable
                .iter()
                .any(|w| win_path_is_same_or_inside(canon_dr, w) && !win_path_eq(canon_dr, w));
            if inside_writable {
                apply_mandatory_label(
                    canon_dr,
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

    pub fn run_sandboxed(policy: &ValidatedPolicy) -> Result<u32, SandboxExecError> {
        if !Path::new(&policy.cwd).is_dir() {
            return Err(SandboxExecError::Error(format!(
                "cwd directory does not exist: {}",
                policy.cwd
            )));
        }

        // 最先声明 RAII 标签恢复守卫，确保无论正常退出、超时还是提前错误返回，
        // 都在子进程退出及 Job Object 关闭（KILL_ON_JOB_CLOSE）之后再恢复目录完整性标签。
        let mut label_restore_guard = IntegrityLabelRestoreGuard::new();
        let job = create_sandbox_job()?;
        let (restricted_token, user_buf) = create_low_integrity_restricted_token()?;
        let user_sid = token_user_sid_ptr(&user_buf);
        prepare_writable_labels(policy, user_sid, &mut label_restore_guard)?;

        let bin_wide = to_wide_null(&policy.bin);
        let mut cmdline_wide = to_wide_null(&policy.command_line);
        let cwd_wide = to_wide_null(&policy.cwd);

        let mut startup_info: STARTUPINFOW = unsafe { mem::zeroed() };
        startup_info.cb = mem::size_of::<STARTUPINFOW>() as u32;
        startup_info.dwFlags = STARTF_USESTDHANDLES;
        startup_info.hStdInput = valid_std_handle(STD_INPUT_HANDLE);
        startup_info.hStdOutput = valid_std_handle(STD_OUTPUT_HANDLE);
        startup_info.hStdError = valid_std_handle(STD_ERROR_HANDLE);

        let mut proc_info: PROCESS_INFORMATION = unsafe { mem::zeroed() };
        // 当策略未提供 env 时传 lpEnvironment = NULL 且不设 CREATE_UNICODE_ENVIRONMENT，
        // 由 Windows 内核原生继承父进程环境块（避免 =C: / =ExitCode 等系统隐藏键被二次编码拦截）。
        let (creation_flags, env_ptr) = match &policy.env_block_utf16 {
            Some(block) => (
                CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                block.as_ptr().cast::<c_void>(),
            ),
            None => (CREATE_SUSPENDED | CREATE_NO_WINDOW, ptr::null()),
        };

        let created = unsafe {
            CreateProcessAsUserW(
                restricted_token.raw(),
                bin_wide.as_ptr(),
                cmdline_wide.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                TRUE,
                creation_flags,
                env_ptr,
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
