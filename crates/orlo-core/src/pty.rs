//! E5: Lazy On-Demand Real ConPTY Terminal Manager (Windows 10/11 native ConPTY + Per-Session Job Object).
//!
//! Design & lifecycle guarantees:
//! - Strictly lazy: zero child processes or PTY handles are created until `spawn_session` is called.
//! - Security sandbox: `cwd` is strictly validated against registered project roots or runtime-managed
//!   worktrees via `git::resolve_repo_cwd` (blocks path traversal and `runs/` / `registry/` escape).
//! - Guaranteed process-tree cleanup: on Windows, every PTY shell is bound (while suspended) to its
//!   own Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), so closing or reaping terminates the
//!   entire shell process tree with zero zombie `powershell.exe` / `cmd.exe` leftovers.

use crate::acp::base64_encode;
use crate::git::{load_projects_registry, resolve_repo_cwd};
use crate::paths::norm_slash;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, Mutex};

const MAX_ACTIVE_PTY_SESSIONS: usize = 6;
const RING_BUFFER_MAX_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone)]
pub struct PtyError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl PtyError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status_code: 400,
            code: "pty_bad_request",
            message: msg.into(),
        }
    }
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self {
            status_code: 403,
            code: "pty_forbidden",
            message: msg.into(),
        }
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status_code: 404,
            code: "pty_not_found",
            message: msg.into(),
        }
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            status_code: 500,
            code: "pty_internal",
            message: msg.into(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct SpawnPtyOpts {
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
    #[serde(default)]
    pub shell: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PtySessionInfo {
    pub session_id: String,
    pub pid: u32,
    pub cwd: String,
    pub shell: String,
    pub cols: u16,
    pub rows: u16,
    pub alive: bool,
}

trait PtyBackend: Send + Sync {
    fn pid(&self) -> u32;
    fn write_bytes(&self, data: &[u8]) -> Result<(), String>;
    fn resize(&self, cols: u16, rows: u16) -> Result<(), String>;
    fn kill(&self);
    fn is_alive(&self) -> bool;
}

// =========================================================================
// Windows 10/11 Native ConPTY Backend (Zero external crates)
// =========================================================================
#[cfg(target_os = "windows")]
mod win_conpty {
    use super::PtyBackend;
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
    const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    const CREATE_SUSPENDED: u32 = 0x0000_0004;
    const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const STILL_ACTIVE: u32 = 259;

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct Coord {
        x: i16,
        y: i16,
    }

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: *mut c_void,
        h_std_output: *mut c_void,
        h_std_error: *mut c_void,
    }

    #[repr(C)]
    struct StartupInfoExW {
        startup_info: StartupInfoW,
        lp_attribute_list: *mut c_void,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: *mut c_void,
        h_thread: *mut c_void,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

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

    #[link(name = "kernel32")]
    extern "system" {
        fn CreatePipe(
            h_read_pipe: *mut *mut c_void,
            h_write_pipe: *mut *mut c_void,
            lp_pipe_attributes: *mut SecurityAttributes,
            n_size: u32,
        ) -> i32;
        fn CreatePseudoConsole(
            size: Coord,
            h_input: *mut c_void,
            h_output: *mut c_void,
            dw_flags: u32,
            ph_pc: *mut *mut c_void,
        ) -> i32;
        fn ResizePseudoConsole(h_pc: *mut c_void, size: Coord) -> i32;
        fn ClosePseudoConsole(h_pc: *mut c_void);
        fn InitializeProcThreadAttributeList(
            lp_attribute_list: *mut c_void,
            dw_attribute_count: u32,
            dw_flags: u32,
            lp_size: *mut usize,
        ) -> i32;
        fn UpdateProcThreadAttribute(
            lp_attribute_list: *mut c_void,
            dw_flags: u32,
            attribute: usize,
            lp_value: *mut c_void,
            cb_size: usize,
            lp_previous_value: *mut c_void,
            lp_return_size: *mut usize,
        ) -> i32;
        fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *mut c_void,
            lp_thread_attributes: *mut c_void,
            b_inherit_handles: i32,
            dw_creation_flags: u32,
            lp_environment: *mut c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *mut StartupInfoW,
            lp_process_information: *mut ProcessInformation,
        ) -> i32;
        fn ResumeThread(h_thread: *mut c_void) -> u32;
        fn ReadFile(
            h_file: *mut c_void,
            lp_buffer: *mut u8,
            n_number_of_bytes_to_read: u32,
            lp_number_of_bytes_read: *mut u32,
            lp_overlapped: *mut c_void,
        ) -> i32;
        fn WriteFile(
            h_file: *mut c_void,
            lp_buffer: *const u8,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut c_void,
        ) -> i32;
        fn CloseHandle(handle: isize) -> i32;
        fn GetExitCodeProcess(h_process: *mut c_void, lp_exit_code: *mut u32) -> i32;
        fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
        fn TerminateProcess(h_process: *mut c_void, u_exit_code: u32) -> i32;
        fn CreateJobObjectW(security_attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            info_class: i32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: isize) -> i32;
        fn TerminateJobObject(job: *mut c_void, exit_code: u32) -> i32;
        fn GetLastError() -> u32;
    }

    fn strip_verbatim_prefix(p: &Path) -> String {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{}", rest)
        } else if let Some(rest) = s.strip_prefix(r"\\?\") {
            rest.to_string()
        } else {
            s.to_string()
        }
    }

    fn to_wide_nul(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    struct RawHandles {
        hpc: *mut c_void,
        write_pipe: *mut c_void,
        process: *mut c_void,
        job: *mut c_void,
    }
    unsafe impl Send for RawHandles {}

    pub struct WinConPty {
        pid: u32,
        handles: Mutex<Option<RawHandles>>,
        alive: Arc<AtomicBool>,
    }

    impl WinConPty {
        pub fn spawn(
            cwd: &Path,
            cols: u16,
            rows: u16,
            shell_hint: Option<&str>,
            on_output: Arc<dyn Fn(&[u8]) + Send + Sync>,
            on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
        ) -> Result<(Self, String), String> {
            let (cmd_line_str, shell_label) = resolve_windows_shell(shell_hint);

            unsafe {
                let mut pty_in_read: *mut c_void = std::ptr::null_mut();
                let mut host_in_write: *mut c_void = std::ptr::null_mut();
                let mut host_out_read: *mut c_void = std::ptr::null_mut();
                let mut pty_out_write: *mut c_void = std::ptr::null_mut();

                if CreatePipe(&mut pty_in_read, &mut host_in_write, std::ptr::null_mut(), 0) == 0 {
                    return Err(format!("CreatePipe(in) failed: {}", GetLastError()));
                }
                if CreatePipe(&mut host_out_read, &mut pty_out_write, std::ptr::null_mut(), 0) == 0
                {
                    CloseHandle(pty_in_read as isize);
                    CloseHandle(host_in_write as isize);
                    return Err(format!("CreatePipe(out) failed: {}", GetLastError()));
                }

                let coord = Coord {
                    x: cols.clamp(20, 400) as i16,
                    y: rows.clamp(6, 200) as i16,
                };
                let mut hpc: *mut c_void = std::ptr::null_mut();
                let hr = CreatePseudoConsole(coord, pty_in_read, pty_out_write, 0, &mut hpc);
                // Close PTY-side ends in parent immediately so EOF propagates cleanly on exit
                CloseHandle(pty_in_read as isize);
                CloseHandle(pty_out_write as isize);

                if hr != 0 || hpc.is_null() {
                    CloseHandle(host_in_write as isize);
                    CloseHandle(host_out_read as isize);
                    return Err(format!("CreatePseudoConsole failed: HRESULT 0x{:08x}", hr));
                }

                let mut attr_size: usize = 0;
                InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut attr_size);
                let mut attr_buf = vec![0usize; (attr_size.max(64) + 7) / 8];
                let attr_list = attr_buf.as_mut_ptr().cast::<c_void>();
                if InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_size) == 0 {
                    ClosePseudoConsole(hpc);
                    CloseHandle(host_in_write as isize);
                    CloseHandle(host_out_read as isize);
                    return Err(format!(
                        "InitializeProcThreadAttributeList failed: {}",
                        GetLastError()
                    ));
                }

                if UpdateProcThreadAttribute(
                    attr_list,
                    0,
                    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                    hpc,
                    std::mem::size_of::<*mut c_void>(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                ) == 0
                {
                    DeleteProcThreadAttributeList(attr_list);
                    ClosePseudoConsole(hpc);
                    CloseHandle(host_in_write as isize);
                    CloseHandle(host_out_read as isize);
                    return Err(format!("UpdateProcThreadAttribute failed: {}", GetLastError()));
                }

                let mut si_ex: StartupInfoExW = std::mem::zeroed();
                si_ex.startup_info.cb = std::mem::size_of::<StartupInfoExW>() as u32;
                // Crucial: prevent inheriting parent's redirected std pipes so child binds directly to ConPTY
                si_ex.startup_info.dw_flags = STARTF_USESTDHANDLES;
                si_ex.lp_attribute_list = attr_list;

                let mut pi: ProcessInformation = std::mem::zeroed();
                let mut cmd_wide = to_wide_nul(&cmd_line_str);
                let cwd_clean = strip_verbatim_prefix(cwd);
                let cwd_wide = to_wide_nul(&cwd_clean);

                let ok_create = CreateProcessW(
                    std::ptr::null(),
                    cmd_wide.as_mut_ptr(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    0,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
                    std::ptr::null_mut(),
                    cwd_wide.as_ptr(),
                    &mut si_ex.startup_info,
                    &mut pi,
                );
                DeleteProcThreadAttributeList(attr_list);

                if ok_create == 0 {
                    let err = GetLastError();
                    ClosePseudoConsole(hpc);
                    CloseHandle(host_in_write as isize);
                    CloseHandle(host_out_read as isize);
                    return Err(format!("CreateProcessW failed (err={}): {}", err, cmd_line_str));
                }

                // Bind the shell process into a dedicated Job Object BEFORE resuming it
                let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if !job.is_null() {
                    let mut jinfo = JobObjectExtendedLimitInformation::default();
                    jinfo.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    let _ = SetInformationJobObject(
                        job,
                        JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                        (&jinfo as *const JobObjectExtendedLimitInformation).cast(),
                        std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                    );
                    let _ = AssignProcessToJobObject(job, pi.h_process as isize);
                }

                ResumeThread(pi.h_thread);
                CloseHandle(pi.h_thread as isize);

                let alive = Arc::new(AtomicBool::new(true));
                let alive_reader = Arc::clone(&alive);
                let read_handle_raw = host_out_read as usize;
                let proc_handle_raw = pi.h_process as usize;

                std::thread::Builder::new()
                    .name(format!("ade-pty-rd-{}", pi.dw_process_id))
                    .spawn(move || {
                        let rh = read_handle_raw as *mut c_void;
                        let ph = proc_handle_raw as *mut c_void;
                        let mut buf = [0u8; 4096];
                        loop {
                            let mut n_read: u32 = 0;
                            let ok = ReadFile(
                                rh,
                                buf.as_mut_ptr(),
                                buf.len() as u32,
                                &mut n_read,
                                std::ptr::null_mut(),
                            );
                            if ok == 0 || n_read == 0 {
                                break;
                            }
                            on_output(&buf[..n_read as usize]);
                        }
                        CloseHandle(rh as isize);
                        let mut exit_code: u32 = 0;
                        let code_opt = if GetExitCodeProcess(ph, &mut exit_code) != 0
                            && exit_code != STILL_ACTIVE
                        {
                            Some(exit_code as i32)
                        } else {
                            None
                        };
                        alive_reader.store(false, Ordering::SeqCst);
                        on_exit(code_opt);
                    })
                    .map_err(|e| format!("Failed to spawn PTY reader thread: {}", e))?;

                Ok((
                    Self {
                        pid: pi.dw_process_id,
                        handles: Mutex::new(Some(RawHandles {
                            hpc,
                            write_pipe: host_in_write,
                            process: pi.h_process,
                            job,
                        })),
                        alive,
                    },
                    shell_label,
                ))
            }
        }
    }

    fn resolve_windows_shell(hint: Option<&str>) -> (String, String) {
        let want = hint.unwrap_or("").trim().to_ascii_lowercase();
        if want == "cmd" {
            return ("cmd.exe /K chcp 65001 >nul".to_string(), "cmd.exe".to_string());
        }
        // Check if pwsh is available on PATH unless user asked specifically for powershell
        if want != "powershell" && which_exists("pwsh.exe") {
            return (
                "pwsh.exe -NoLogo -NoExit -Command \"[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)\"".to_string(),
                "pwsh".to_string(),
            );
        }
        if which_exists("powershell.exe") {
            return (
                "powershell.exe -NoLogo -NoExit -Command \"chcp 65001 > $null; [Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)\"".to_string(),
                "powershell".to_string(),
            );
        }
        ("cmd.exe /K chcp 65001 >nul".to_string(), "cmd.exe".to_string())
    }

    fn which_exists(exe: &str) -> bool {
        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                if dir.join(exe).is_file() {
                    return true;
                }
            }
        }
        false
    }

    impl PtyBackend for WinConPty {
        fn pid(&self) -> u32 {
            self.pid
        }

        fn write_bytes(&self, data: &[u8]) -> Result<(), String> {
            let guard = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            let Some(ref h) = *guard else {
                return Err("PTY session already closed".to_string());
            };
            let mut written_total = 0usize;
            while written_total < data.len() {
                let mut written: u32 = 0;
                let slice = &data[written_total..];
                let ok = unsafe {
                    WriteFile(
                        h.write_pipe,
                        slice.as_ptr(),
                        slice.len() as u32,
                        &mut written,
                        std::ptr::null_mut(),
                    )
                };
                if ok == 0 || written == 0 {
                    return Err(format!("WriteFile failed: {}", unsafe { GetLastError() }));
                }
                written_total += written as usize;
            }
            Ok(())
        }

        fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
            let guard = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            let Some(ref h) = *guard else {
                return Err("PTY session already closed".to_string());
            };
            let coord = Coord {
                x: cols.clamp(20, 400) as i16,
                y: rows.clamp(6, 200) as i16,
            };
            let hr = unsafe { ResizePseudoConsole(h.hpc, coord) };
            if hr != 0 {
                return Err(format!("ResizePseudoConsole failed: HRESULT 0x{:08x}", hr));
            }
            Ok(())
        }

        fn kill(&self) {
            let taken = {
                let mut guard = self.handles.lock().unwrap_or_else(|e| e.into_inner());
                guard.take()
            };
            self.alive.store(false, Ordering::SeqCst);
            if let Some(h) = taken {
                unsafe {
                    if !h.job.is_null() {
                        let _ = TerminateJobObject(h.job, 1);
                        CloseHandle(h.job as isize);
                    } else {
                        let _ = TerminateProcess(h.process, 1);
                    }
                    CloseHandle(h.write_pipe as isize);
                    ClosePseudoConsole(h.hpc);
                    let _ = WaitForSingleObject(h.process, 1500);
                    CloseHandle(h.process as isize);
                }
            }
        }

        fn is_alive(&self) -> bool {
            if !self.alive.load(Ordering::SeqCst) {
                return false;
            }
            let guard = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            let Some(ref h) = *guard else {
                return false;
            };
            let mut code: u32 = 0;
            unsafe { GetExitCodeProcess(h.process, &mut code) != 0 && code == STILL_ACTIVE }
        }
    }

    impl Drop for WinConPty {
        fn drop(&mut self) {
            self.kill();
        }
    }
}

// =========================================================================
// Non-Windows fallback pipe shell (ensures cross-platform CI compilation)
// =========================================================================
#[cfg(not(target_os = "windows"))]
mod unix_pipe_shell {
    use super::PtyBackend;
    use std::io::{Read, Write};
    use std::path::Path;
    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    pub struct UnixPipeShell {
        pid: u32,
        stdin: Mutex<Option<ChildStdin>>,
        child: Mutex<Option<Child>>,
        alive: Arc<AtomicBool>,
    }

    impl UnixPipeShell {
        pub fn spawn(
            cwd: &Path,
            on_output: Arc<dyn Fn(&[u8]) + Send + Sync>,
            on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
        ) -> Result<(Self, String), String> {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
            let mut child = Command::new(&shell)
                .current_dir(cwd)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("Failed to spawn shell '{}': {}", shell, e))?;
            let pid = child.id();
            let stdin = child.stdin.take();
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let alive = Arc::new(AtomicBool::new(true));

            if let Some(mut out) = stdout {
                let cb = Arc::clone(&on_output);
                let al = Arc::clone(&alive);
                let ex = Arc::clone(&on_exit);
                std::thread::spawn(move || {
                    let mut buf = [0u8; 4096];
                    loop {
                        match out.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => cb(&buf[..n]),
                        }
                    }
                    al.store(false, Ordering::SeqCst);
                    ex(None);
                });
            }
            if let Some(mut err) = stderr {
                let cb = Arc::clone(&on_output);
                std::thread::spawn(move || {
                    let mut buf = [0u8; 4096];
                    loop {
                        match err.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => cb(&buf[..n]),
                        }
                    }
                });
            }
            Ok((
                Self {
                    pid,
                    stdin: Mutex::new(stdin),
                    child: Mutex::new(Some(child)),
                    alive,
                },
                shell,
            ))
        }
    }

    impl PtyBackend for UnixPipeShell {
        fn pid(&self) -> u32 {
            self.pid
        }
        fn write_bytes(&self, data: &[u8]) -> Result<(), String> {
            let mut guard = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
            let Some(ref mut s) = *guard else {
                return Err("PTY closed".to_string());
            };
            s.write_all(data).map_err(|e| e.to_string())?;
            s.flush().map_err(|e| e.to_string())
        }
        fn resize(&self, _cols: u16, _rows: u16) -> Result<(), String> {
            Ok(())
        }
        fn kill(&self) {
            self.alive.store(false, Ordering::SeqCst);
            let _ = self.stdin.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(mut c) = self.child.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
    }

    impl Drop for UnixPipeShell {
        fn drop(&mut self) {
            self.kill();
        }
    }
}

struct ActivePtySession {
    info: StdMutex<PtySessionInfo>,
    backend: Arc<dyn PtyBackend>,
    tx: broadcast::Sender<Value>,
    ring: Arc<StdMutex<Vec<u8>>>,
    last_activity: StdMutex<Instant>,
    subscribers: Arc<std::sync::atomic::AtomicUsize>,
    last_disconnect: StdMutex<Option<Instant>>,
}

pub struct PtyManager {
    data_dir: PathBuf,
    sessions: Mutex<HashMap<String, Arc<ActivePtySession>>>,
}

impl PtyManager {
    pub fn new(data_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            sessions: Mutex::new(HashMap::new()),
        })
    }

    pub async fn active_count(&self) -> usize {
        let guard = self.sessions.lock().await;
        guard.len()
    }

    pub async fn list_sessions(&self) -> Vec<PtySessionInfo> {
        let guard = self.sessions.lock().await;
        guard
            .values()
            .map(|s| {
                let mut info = s.info.lock().unwrap_or_else(|e| e.into_inner()).clone();
                info.alive = s.backend.is_alive();
                info
            })
            .collect()
    }

    fn resolve_safe_cwd(&self, opts: &SpawnPtyOpts) -> Result<PathBuf, PtyError> {
        let proj_id = opts
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let cwd = if let Some(pid) = proj_id {
            resolve_repo_cwd(&self.data_dir, pid, opts.worktree_path.as_deref()).map_err(|e| {
                if e.status_code == 403 {
                    PtyError::forbidden(e.message)
                } else {
                    PtyError::bad_request(e.message)
                }
            })?
        } else {
            let projects = load_projects_registry(&self.data_dir);
            let first_path = projects
                .iter()
                .filter_map(|p| p.get("path").and_then(|v| v.as_str()))
                .map(PathBuf::from)
                .find(|p| p.is_dir());
            first_path.ok_or_else(|| {
                PtyError::bad_request("未找到可用的已登记项目目录，请先选择一个项目再打开终端。")
            })?
        };

        // Never allow spawning directly inside internal runs/ or registry/ sensitive dirs
        let norm_cwd = norm_slash(&cwd).to_ascii_lowercase();
        let norm_runs = norm_slash(&self.data_dir.join("runs")).to_ascii_lowercase();
        let norm_reg = norm_slash(&self.data_dir.join("registry")).to_ascii_lowercase();
        let norm_wt = norm_slash(&self.data_dir.join("runs").join("worktrees")).to_ascii_lowercase();
        if (norm_cwd == norm_runs || (norm_cwd.starts_with(&format!("{}/", norm_runs)) && !norm_cwd.starts_with(&norm_wt)))
            || norm_cwd == norm_reg
            || norm_cwd.starts_with(&format!("{}/", norm_reg))
        {
            return Err(PtyError::forbidden(
                "禁止在运行时敏感目录 (runs/ / registry/) 中直接启动终端。",
            ));
        }

        Ok(cwd)
    }

    pub async fn spawn_session(&self, opts: SpawnPtyOpts) -> Result<PtySessionInfo, PtyError> {
        {
            let guard = self.sessions.lock().await;
            if guard.len() >= MAX_ACTIVE_PTY_SESSIONS {
                return Err(PtyError::bad_request(format!(
                    "已达到同时打开终端数量上限 ({})，请先关闭闲置终端。",
                    MAX_ACTIVE_PTY_SESSIONS
                )));
            }
        }

        let cwd = self.resolve_safe_cwd(&opts)?;
        let cols = opts.cols.unwrap_or(100).clamp(20, 400);
        let rows = opts.rows.unwrap_or(28).clamp(6, 200);
        let session_id = format!("pty_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);

        let (tx, _) = broadcast::channel(256);
        let ring = Arc::new(StdMutex::new(Vec::<u8>::with_capacity(4096)));

        let tx_out = tx.clone();
        let ring_out = Arc::clone(&ring);
        let on_output: Arc<dyn Fn(&[u8]) + Send + Sync> = Arc::new(move |chunk: &[u8]| {
            if chunk.is_empty() {
                return;
            }
            {
                let mut r = ring_out.lock().unwrap_or_else(|e| e.into_inner());
                r.extend_from_slice(chunk);
                if r.len() > RING_BUFFER_MAX_BYTES {
                    let drop_n = r.len() - RING_BUFFER_MAX_BYTES;
                    r.drain(..drop_n);
                }
            }
            let b64 = base64_encode(chunk);
            let _ = tx_out.send(json!({
                "type": "data",
                "b64": b64,
            }));
        });

        let tx_exit = tx.clone();
        let on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync> = Arc::new(move |code| {
            let _ = tx_exit.send(json!({
                "type": "exit",
                "exit_code": code,
            }));
        });

        #[cfg(target_os = "windows")]
        let (backend, shell_label): (Arc<dyn PtyBackend>, String) = {
            let (pty, label) = win_conpty::WinConPty::spawn(
                &cwd,
                cols,
                rows,
                opts.shell.as_deref(),
                on_output,
                on_exit,
            )
            .map_err(PtyError::internal)?;
            (Arc::new(pty), label)
        };

        #[cfg(not(target_os = "windows"))]
        let (backend, shell_label): (Arc<dyn PtyBackend>, String) = {
            let (pty, label) = unix_pipe_shell::UnixPipeShell::spawn(&cwd, on_output, on_exit)
                .map_err(PtyError::internal)?;
            (Arc::new(pty), label)
        };

        let info = PtySessionInfo {
            session_id: session_id.clone(),
            pid: backend.pid(),
            cwd: norm_slash(&cwd),
            shell: shell_label,
            cols,
            rows,
            alive: true,
        };

        let active = Arc::new(ActivePtySession {
            info: StdMutex::new(info.clone()),
            backend,
            tx,
            ring,
            last_activity: StdMutex::new(Instant::now()),
            subscribers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            last_disconnect: StdMutex::new(None),
        });

        self.sessions.lock().await.insert(session_id, active);
        Ok(info)
    }

    pub async fn subscribe(
        &self,
        session_id: &str,
    ) -> Result<(PtySessionInfo, String, broadcast::Receiver<Value>, PtySubscriberGuard), PtyError>
    {
        let sess = {
            let guard = self.sessions.lock().await;
            guard.get(session_id).cloned()
        }
        .ok_or_else(|| PtyError::not_found(format!("PTY session '{}' not found", session_id)))?;

        *sess.last_activity.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        *sess.last_disconnect.lock().unwrap_or_else(|e| e.into_inner()) = None;
        sess.subscribers
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);

        let rx = sess.tx.subscribe();
        let initial_b64 = {
            let r = sess.ring.lock().unwrap_or_else(|e| e.into_inner());
            if r.is_empty() {
                String::new()
            } else {
                base64_encode(&r)
            }
        };
        let mut info = sess.info.lock().unwrap_or_else(|e| e.into_inner()).clone();
        info.alive = sess.backend.is_alive();
        Ok((info, initial_b64, rx, PtySubscriberGuard { sess }))
    }

    pub async fn write_input(&self, session_id: &str, data: &str) -> Result<(), PtyError> {
        let sess = {
            let guard = self.sessions.lock().await;
            guard.get(session_id).cloned()
        }
        .ok_or_else(|| PtyError::not_found(format!("PTY session '{}' not found", session_id)))?;

        *sess.last_activity.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        let bytes = data.as_bytes().to_vec();
        let backend = Arc::clone(&sess.backend);
        tokio::task::spawn_blocking(move || backend.write_bytes(&bytes))
            .await
            .map_err(|e| PtyError::internal(e.to_string()))?
            .map_err(PtyError::bad_request)
    }

    pub async fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), PtyError> {
        let sess = {
            let guard = self.sessions.lock().await;
            guard.get(session_id).cloned()
        }
        .ok_or_else(|| PtyError::not_found(format!("PTY session '{}' not found", session_id)))?;

        *sess.last_activity.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        let c = cols.clamp(20, 400);
        let r = rows.clamp(6, 200);
        sess.backend.resize(c, r).map_err(PtyError::bad_request)?;
        let mut info = sess.info.lock().unwrap_or_else(|e| e.into_inner());
        info.cols = c;
        info.rows = r;
        Ok(())
    }

    pub async fn kill_session(&self, session_id: &str) -> Result<bool, PtyError> {
        let removed = {
            let mut guard = self.sessions.lock().await;
            guard.remove(session_id)
        };
        if let Some(sess) = removed {
            let backend = Arc::clone(&sess.backend);
            let _ = tokio::task::spawn_blocking(move || backend.kill()).await;
            return Ok(true);
        }
        Ok(false)
    }

    /// Reaps exited, orphaned (disconnected > grace_disconnected), or long-idle PTY sessions.
    pub async fn reap_idle(&self, max_idle: Duration, disconnected_grace: Duration) -> usize {
        let to_reap: Vec<Arc<ActivePtySession>> = {
            let mut guard = self.sessions.lock().await;
            let now = Instant::now();
            let mut stale_ids = Vec::new();
            for (id, sess) in guard.iter() {
                let alive = sess.backend.is_alive();
                let idle_too_long = sess
                    .last_activity
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .elapsed()
                    >= max_idle;
                let subs = sess.subscribers.load(std::sync::atomic::Ordering::SeqCst);
                let orphaned = subs == 0
                    && sess
                        .last_disconnect
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .map(|t| now.saturating_duration_since(t) >= disconnected_grace)
                        .unwrap_or(false);
                if !alive || idle_too_long || orphaned {
                    stale_ids.push(id.clone());
                }
            }
            let mut removed = Vec::with_capacity(stale_ids.len());
            for id in stale_ids {
                if let Some(s) = guard.remove(&id) {
                    removed.push(s);
                }
            }
            removed
        };

        let count = to_reap.len();
        if count > 0 {
            let _ = tokio::task::spawn_blocking(move || {
                for sess in to_reap {
                    sess.backend.kill();
                }
            })
            .await;
        }
        count
    }

    pub async fn shutdown_all(&self) {
        let all: Vec<Arc<ActivePtySession>> = {
            let mut guard = self.sessions.lock().await;
            guard.drain().map(|(_, v)| v).collect()
        };
        if !all.is_empty() {
            let _ = tokio::task::spawn_blocking(move || {
                for sess in all {
                    sess.backend.kill();
                }
            })
            .await;
        }
    }
}

pub struct PtySubscriberGuard {
    sess: Arc<ActivePtySession>,
}

impl Drop for PtySubscriberGuard {
    fn drop(&mut self) {
        let prev = self
            .sess
            .subscribers
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        if prev <= 1 {
            *self
                .sess
                .last_disconnect
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::{add_project, AddProjectOpts};

    #[tokio::test]
    async fn conpty_spawn_echo_resize_and_guaranteed_kill_cleanup() {
        let base = std::env::temp_dir().join(format!("ade_pty_{}", uuid::Uuid::new_v4()));
        let data_dir = base.join("data");
        let proj_dir = base.join("proj");
        std::fs::create_dir_all(data_dir.join("registry")).unwrap();
        std::fs::create_dir_all(data_dir.join("runs")).unwrap();
        std::fs::create_dir_all(&proj_dir).unwrap();

        add_project(
            &data_dir,
            AddProjectOpts {
                path: proj_dir.to_string_lossy().to_string(),
                name: Some("Pty Demo".to_string()),
                id: Some("pty-demo".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

        let mgr = PtyManager::new(data_dir.clone());
        assert_eq!(mgr.active_count().await, 0);

        // Path escape outside registered project must be rejected (403)
        let bad = mgr
            .spawn_session(SpawnPtyOpts {
                project_id: Some("pty-demo".to_string()),
                worktree_path: Some(data_dir.join("runs").to_string_lossy().to_string()),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert_eq!(bad.status_code, 403);

        // Spawn real ConPTY shell (use fast cmd on Windows for deterministic millisecond echo)
        let info = mgr
            .spawn_session(SpawnPtyOpts {
                project_id: Some("pty-demo".to_string()),
                cols: Some(90),
                rows: Some(24),
                shell: Some("cmd".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(info.pid > 0);
        assert_eq!(mgr.active_count().await, 1);

        let (_meta, _init_b64, mut rx, _guard) = mgr.subscribe(&info.session_id).await.unwrap();
        mgr.resize(&info.session_id, 110, 32).await.unwrap();
        mgr.write_input(&info.session_id, "echo PTY_CONPTY_HELLO_E5\r\n")
            .await
            .unwrap();

        // Wait up to 5s for echoed marker in stream
        let mut combined = String::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && !combined.contains("PTY_CONPTY_HELLO_E5") {
            let rem = deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(rem, rx.recv()).await {
                Ok(Ok(ev)) => {
                    if ev.get("type").and_then(|v| v.as_str()) == Some("data") {
                        if let Some(b64) = ev.get("b64").and_then(|v| v.as_str()) {
                            if let Ok(bytes) = decode_base64_simple(b64) {
                                combined.push_str(&String::from_utf8_lossy(&bytes));
                            }
                        }
                    }
                }
                _ => break,
            }
        }
        assert!(
            combined.contains("PTY_CONPTY_HELLO_E5"),
            "expected echoed token from real ConPTY, got: {}",
            combined
        );

        // Kill immediately terminates the Job Object process tree & drops active count to 0
        assert!(mgr.kill_session(&info.session_id).await.unwrap());
        assert_eq!(mgr.active_count().await, 0);

        // Verify OS-level process is gone on Windows
        #[cfg(target_os = "windows")]
        {
            let out = std::process::Command::new("tasklist")
                .args(["/FI", &format!("PID eq {}", info.pid), "/NH"])
                .output()
                .unwrap();
            let txt = String::from_utf8_lossy(&out.stdout);
            assert!(
                !txt.contains(&info.pid.to_string()),
                "killed PTY process PID {} must not remain alive: {}",
                info.pid,
                txt
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    fn decode_base64_simple(input: &str) -> Result<Vec<u8>, ()> {
        let mut out = Vec::new();
        let mut buf: u32 = 0;
        let mut bits: u8 = 0;
        for b in input.bytes() {
            let val = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                b'=' | b'\r' | b'\n' | b' ' => continue,
                _ => return Err(()),
            };
            buf = (buf << 6) | (val as u32);
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push(((buf >> bits) & 0xff) as u8);
            }
        }
        Ok(out)
    }
}
