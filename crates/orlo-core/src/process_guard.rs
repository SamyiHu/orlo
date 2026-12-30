//! Cross-platform process tree cleanup guard & OS-level light sandbox.
//!
//! Pure Rust with zero external crates:
//! - Binds the host process to a Win32 Job Object (`KILL_ON_JOB_CLOSE`) so spawned child trees
//!   never leak as zombies on crash/exit.
//! - Provides OS-level light sandboxing for untrusted/triage execution:
//!   - Sensitive host environment variable scrubbing (`*_API_KEY`, `*_TOKEN`, `*_SECRET*`).
//!   - Windows `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE)` capability probe & restricted
//!     Job Object (`ACTIVE_PROCESS` + `JOB_MEMORY` + `UILIMIT_ALL`) confining spawned commands.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::process::Command;

pub const DEFAULT_SCRUBBED_ENV_EXACT: &[&str] = &[
    "ORLO_API_TOKEN",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "DEEPSEEK_API_KEY",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "HF_TOKEN",
    "NPM_TOKEN",
    "PYPI_TOKEN",
];

fn is_sensitive_env_key(key: &str) -> bool {
    let up = key.trim().to_ascii_uppercase();
    if DEFAULT_SCRUBBED_ENV_EXACT.contains(&up.as_str()) {
        return true;
    }
    up.ends_with("_API_KEY")
        || up.ends_with("_SECRET_KEY")
        || up.ends_with("_ACCESS_TOKEN")
        || up.contains("PRIVATE_KEY")
        || up.contains("PASSWORD")
}

/// Scrubs sensitive host environment variables from a `tokio::process::Command` unless
/// explicitly allowlisted by the caller (e.g. provider-configured overrides).
pub fn apply_sandbox_env(cmd: &mut Command, allow_keys: &HashSet<String>) -> usize {
    let mut removed = 0usize;
    for (k, _) in std::env::vars() {
        if allow_keys.contains(&k) {
            continue;
        }
        if is_sensitive_env_key(&k) {
            cmd.env_remove(&k);
            removed += 1;
        }
    }
    removed
}

#[cfg(target_os = "windows")]
mod win {
    use std::ffi::c_void;
    use std::sync::OnceLock;

    const JOB_OBJECT_BASIC_UI_RESTRICTIONS: i32 = 4;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: u32 = 0x0000_0008;
    const JOB_OBJECT_LIMIT_JOB_MEMORY: u32 = 0x0000_0200;
    const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x0000_0800;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_UILIMIT_HANDLES: u32 = 0x0000_0001;
    const JOB_OBJECT_UILIMIT_READCLIPBOARD: u32 = 0x0000_0002;
    const JOB_OBJECT_UILIMIT_WRITECLIPBOARD: u32 = 0x0000_0004;
    const JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS: u32 = 0x0000_0008;
    const JOB_OBJECT_UILIMIT_DISPLAYSETTINGS: u32 = 0x0000_0010;
    const JOB_OBJECT_UILIMIT_GLOBALATOMS: u32 = 0x0000_0020;
    const JOB_OBJECT_UILIMIT_DESKTOP: u32 = 0x0000_0040;
    const JOB_OBJECT_UILIMIT_EXITWINDOWS: u32 = 0x0000_0080;

    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_DUPLICATE: u32 = 0x0002;
    const TOKEN_ASSIGN_PRIMARY: u32 = 0x0001;
    const DISABLE_MAX_PRIVILEGE: u32 = 0x0001;

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[repr(C)]
    struct JobObjectBasicUiRestrictions {
        ui_restrictions_class: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(security_attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            info_class: i32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: isize) -> i32;
        fn GetCurrentProcess() -> isize;
        fn CloseHandle(handle: isize) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process_handle: isize,
            desired_access: u32,
            token_handle: *mut *mut c_void,
        ) -> i32;
        fn CreateRestrictedToken(
            existing_token: *mut c_void,
            flags: u32,
            disable_sid_count: u32,
            sids_to_disable: *const c_void,
            delete_privilege_count: u32,
            privileges_to_delete: *const c_void,
            restricted_sid_count: u32,
            sids_to_restrict: *const c_void,
            new_token_handle: *mut *mut c_void,
        ) -> i32;
    }

    static JOB_HANDLE: OnceLock<usize> = OnceLock::new();

    pub fn init() -> bool {
        let h = *JOB_HANDLE.get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return 0;
            }
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            let ok_info = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                (&info as *const JobObjectExtendedLimitInformation).cast(),
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok_info == 0 {
                let _ = CloseHandle(job as isize);
                return 0;
            }
            let ok_assign = AssignProcessToJobObject(job, GetCurrentProcess());
            if ok_assign == 0 {
                let _ = CloseHandle(job as isize);
                return 0;
            }
            job as usize
        });
        h != 0
    }

    /// Probes whether the current Windows user session supports `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE)`.
    pub fn probe_restricted_token_support() -> bool {
        unsafe {
            let mut proc_token: *mut c_void = std::ptr::null_mut();
            let ok_open = OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY,
                &mut proc_token,
            );
            if ok_open == 0 || proc_token.is_null() {
                return false;
            }
            let mut restricted: *mut c_void = std::ptr::null_mut();
            let ok_res = CreateRestrictedToken(
                proc_token,
                DISABLE_MAX_PRIVILEGE,
                0,
                std::ptr::null(),
                0,
                std::ptr::null(),
                0,
                std::ptr::null(),
                &mut restricted,
            );
            let _ = CloseHandle(proc_token as isize);
            if ok_res != 0 && !restricted.is_null() {
                let _ = CloseHandle(restricted as isize);
                true
            } else {
                false
            }
        }
    }

    /// RAII handle for an isolated sandbox Job Object with memory, process-count, and UI restrictions.
    pub struct SandboxJob {
        handle: *mut c_void,
        pub ui_restricted: bool,
    }

    unsafe impl Send for SandboxJob {}
    unsafe impl Sync for SandboxJob {}

    impl SandboxJob {
        pub fn create(max_memory_mb: usize, max_processes: u32) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                    | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
                    | JOB_OBJECT_LIMIT_JOB_MEMORY;
                info.basic_limit_information.active_process_limit = max_processes.clamp(1, 32);
                info.job_memory_limit = max_memory_mb.clamp(64, 4096) * 1024 * 1024;
                let ok_ext = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                    (&info as *const JobObjectExtendedLimitInformation).cast(),
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok_ext == 0 {
                    let _ = CloseHandle(job as isize);
                    return None;
                }
                let ui = JobObjectBasicUiRestrictions {
                    ui_restrictions_class: JOB_OBJECT_UILIMIT_HANDLES
                        | JOB_OBJECT_UILIMIT_READCLIPBOARD
                        | JOB_OBJECT_UILIMIT_WRITECLIPBOARD
                        | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
                        | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
                        | JOB_OBJECT_UILIMIT_GLOBALATOMS
                        | JOB_OBJECT_UILIMIT_DESKTOP
                        | JOB_OBJECT_UILIMIT_EXITWINDOWS,
                };
                let ok_ui = SetInformationJobObject(
                    job,
                    JOB_OBJECT_BASIC_UI_RESTRICTIONS,
                    (&ui as *const JobObjectBasicUiRestrictions).cast(),
                    std::mem::size_of::<JobObjectBasicUiRestrictions>() as u32,
                );
                Some(Self {
                    handle: job,
                    ui_restricted: ok_ui != 0,
                })
            }
        }

        pub fn assign_child(&self, raw_handle: isize) -> bool {
            unsafe { AssignProcessToJobObject(self.handle, raw_handle) != 0 }
        }
    }

    impl Drop for SandboxJob {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    let _ = CloseHandle(self.handle as isize);
                }
            }
        }
    }
}

/// Idempotently installs the process-tree cleanup guard. Returns `true` if a new Job Object was bound.
pub fn init_process_guard() -> bool {
    #[cfg(target_os = "windows")]
    {
        win::init()
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// Reports OS-level light sandbox capabilities available on the current host.
pub fn probe_os_sandbox_capabilities(data_dir: &Path) -> Value {
    let cfg = crate::settings::load_sandbox_config(data_dir);
    #[cfg(target_os = "windows")]
    {
        static WIN_SANDBOX_CAPS: OnceLock<(bool, bool, bool)> = OnceLock::new();
        let (job_supported, ui_restrictions, restricted_token) = *WIN_SANDBOX_CAPS.get_or_init(|| {
            let rt = win::probe_restricted_token_support();
            let job_probe = win::SandboxJob::create(256, 8);
            let ui = job_probe.as_ref().map(|j| j.ui_restricted).unwrap_or(false);
            (job_probe.is_some(), ui, rt)
        });
        json!({
            "platform": "windows",
            "job_object_supported": job_supported,
            "ui_restrictions_supported": ui_restrictions,
            "restricted_token_supported": restricted_token,
            "os_restricted_triage": cfg.get("os_restricted_triage").and_then(|v| v.as_bool()).unwrap_or(true),
            "scrub_sensitive_env": cfg.get("scrub_sensitive_env").and_then(|v| v.as_bool()).unwrap_or(true),
            "sandbox_level": if restricted_token && ui_restrictions {
                "win32_job_ui_restricted_token_ready"
            } else if job_supported {
                "win32_job_env_scrubbed"
            } else {
                "env_scrubbed"
            }
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        json!({
            "platform": std::env::consts::OS,
            "job_object_supported": false,
            "ui_restrictions_supported": false,
            "restricted_token_supported": false,
            "os_restricted_triage": cfg.get("os_restricted_triage").and_then(|v| v.as_bool()).unwrap_or(true),
            "scrub_sensitive_env": cfg.get("scrub_sensitive_env").and_then(|v| v.as_bool()).unwrap_or(true),
            "sandbox_level": "posix_env_scrubbed"
        })
    }
}

#[derive(Debug, Clone)]
pub struct SandboxedExecOutput {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub sandbox_level: &'static str,
    pub scrubbed_env_count: usize,
}

/// Runs a non-interactive command inside an OS-confined light sandbox (scrubbed secrets +
/// Windows resource/UI-restricted Job Object on Windows + hard timeout + kill_on_drop).
pub async fn run_sandboxed_command(
    program: &str,
    args: &[String],
    cwd: &Path,
    extra_env: &[(&str, String)],
    timeout_sec: u64,
    max_memory_mb: usize,
) -> Result<SandboxedExecOutput, String> {
    let t0 = Instant::now();
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000);

    let allow = HashSet::new();
    let scrubbed = apply_sandbox_env(&mut cmd, &allow);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("Sandbox spawn '{}' failed: {}", program, e))?;

    #[cfg(target_os = "windows")]
    let (_job_guard, sandbox_level) = {
        let mut level = "win32_env_scrubbed";
        let job = win::SandboxJob::create(max_memory_mb, 16);
        if let Some(ref j) = job {
            if let Some(raw_h) = child.raw_handle() {
                if j.assign_child(raw_h as isize) {
                    level = if j.ui_restricted {
                        "win32_job_ui_confined"
                    } else {
                        "win32_job_confined"
                    };
                }
            }
        }
        (job, level)
    };
    #[cfg(not(target_os = "windows"))]
    let sandbox_level = {
        let _ = max_memory_mb;
        "posix_env_scrubbed"
    };

    match tokio::time::timeout(
        Duration::from_secs(timeout_sec.clamp(2, 120)),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(out)) => Ok(SandboxedExecOutput {
            exit_code: out.status.code(),
            timed_out: false,
            duration_ms: t0.elapsed().as_millis() as u64,
            stdout: String::from_utf8_lossy(&out.stdout).to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).to_string(),
            sandbox_level,
            scrubbed_env_count: scrubbed,
        }),
        Ok(Err(e)) => Err(format!("Sandbox wait failed: {}", e)),
        Err(_) => Ok(SandboxedExecOutput {
            exit_code: None,
            timed_out: true,
            duration_ms: t0.elapsed().as_millis() as u64,
            stdout: String::new(),
            stderr: format!("Timed out after {}s", timeout_sec),
            sandbox_level,
            scrubbed_env_count: scrubbed,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_process_guard_is_idempotent_and_probes_os_sandbox() {
        let _ = init_process_guard();
        let _ = init_process_guard();
        let tmp = std::env::temp_dir().join(format!("ade_sb_probe_{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&tmp);
        let cap = probe_os_sandbox_capabilities(&tmp);
        assert!(cap["sandbox_level"].as_str().is_some());
        #[cfg(target_os = "windows")]
        {
            assert_eq!(cap["platform"], "windows");
            assert_eq!(cap["job_object_supported"], true);
            assert_eq!(cap["restricted_token_supported"], true);
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn sandboxed_command_scrubs_sensitive_env_and_confines_job() {
        let tmp = std::env::temp_dir().join(format!("ade_sb_run_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::env::set_var("TEST_DUMMY_API_KEY", "super-secret-xyz");

        let (prog, args) = if cfg!(windows) {
            (
                "powershell",
                vec![
                    "-NoProfile".to_string(),
                    "-Command".to_string(),
                    "Write-Output ('LEAK=' + $env:TEST_DUMMY_API_KEY + '|TAG=' + $env:SAFE_TAG)".to_string(),
                ],
            )
        } else {
            (
                "sh",
                vec![
                    "-c".to_string(),
                    "echo \"LEAK=${TEST_DUMMY_API_KEY}|TAG=${SAFE_TAG}\"".to_string(),
                ],
            )
        };
        let out = run_sandboxed_command(
            prog,
            &args,
            &tmp,
            &[("SAFE_TAG", "ok_sandbox".to_string())],
            15,
            512,
        )
        .await
        .unwrap();
        std::env::remove_var("TEST_DUMMY_API_KEY");

        assert_eq!(out.exit_code, Some(0));
        assert!(!out.stdout.contains("super-secret-xyz"), "Secret env leaked: {}", out.stdout);
        assert!(out.stdout.contains("TAG=ok_sandbox"), "got: {}", out.stdout);
        assert!(out.scrubbed_env_count >= 1);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
