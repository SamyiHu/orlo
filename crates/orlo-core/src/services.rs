//! Native OS services: Win32 working-set trim, perf diagnostics, storage cleanup, and FS browse.

use crate::paths::norm_slash;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

#[derive(Debug, Serialize)]
pub struct MemoryTrimReport {
    pub host_before_mb: f64,
    pub host_after_mb: f64,
    pub sidecar_before_mb: Option<f64>,
    pub sidecar_after_mb: Option<f64>,
    pub trimmed: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct NativeStorageStats {
    pub runs_bytes: u64,
    pub logs_bytes: u64,
    pub memory_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct NativePerfStats {
    pub host_pid: u32,
    pub host_rss_mb: f64,
    pub host_private_mb: f64,
    pub sidecar_pid: Option<u32>,
    pub sidecar_rss_mb: Option<f64>,
    pub storage: NativeStorageStats,
    pub engine: &'static str,
}

#[derive(Debug, Serialize)]
pub struct BootMetrics {
    pub env_probe_ms: u64,
    pub create_app_ms: u64,
    pub ready_ms: u64,
}

#[derive(Debug, Serialize, Default, Clone)]
pub struct ResourceLifecycleStats {
    pub live_sessions: usize,
    pub pooled_connections: usize,
    pub copilot_sessions: usize,
    pub warm_workers: usize,
    pub plugin_bridges: usize,
    pub swarm_runs: usize,
}

/// Full FastAPI-compatible `PerfDiagnosticsPayload` returned by `GET /api/diagnostics/perf`.
#[derive(Debug, Serialize)]
pub struct PerfDiagnosticsPayload {
    pub pid: u32,
    pub uptime_sec: f64,
    pub started_at: f64,
    pub rss_mb: f64,
    pub private_mb: f64,
    pub threads: usize,
    pub event_loop_lag_ms: f64,
    pub active_acp_sessions: usize,
    pub sse_subscribers: usize,
    pub bots_count: usize,
    pub lifecycle: ResourceLifecycleStats,
    pub boot_metrics: BootMetrics,
    pub storage: NativeStorageStats,
    #[serde(rename = "_engine")]
    pub engine: &'static str,
}

#[derive(Debug, Serialize)]
pub struct NativeCleanupReport {
    pub ok: bool,
    pub days: u64,
    pub removed_items: usize,
    pub freed_bytes: u64,
    pub engine: &'static str,
}

#[derive(Debug, Serialize)]
pub struct NativeFsEntry {
    pub name: String,
    pub path: String,
    pub kind: &'static str,
    pub is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ext: Option<String>,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct NativeFsBrowseResult {
    pub current: String,
    pub parent: Option<String>,
    pub drives: Vec<String>,
    pub entries: Vec<NativeFsEntry>,
    pub engine: &'static str,
}

#[cfg(target_os = "windows")]
mod win_mem {
    #[repr(C)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }

    const PROCESS_SET_QUOTA: u32 = 0x0100;
    const PROCESS_QUERY_INFORMATION: u32 = 0x0400;
    const PROCESS_VM_READ: u32 = 0x0010;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> isize;
        fn CloseHandle(handle: isize) -> i32;
        fn SetProcessWorkingSetSize(
            process: isize,
            min_working_set_size: usize,
            max_working_set_size: usize,
        ) -> i32;
        fn K32GetProcessMemoryInfo(
            process: isize,
            counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
    }

    fn mem_for_handle(handle: isize) -> (f64, f64) {
        if handle == 0 {
            return (0.0, 0.0);
        }
        let mut counters = ProcessMemoryCounters {
            cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
            page_fault_count: 0,
            peak_working_set_size: 0,
            working_set_size: 0,
            quota_peak_paged_pool_usage: 0,
            quota_paged_pool_usage: 0,
            quota_peak_non_paged_pool_usage: 0,
            quota_non_paged_pool_usage: 0,
            pagefile_usage: 0,
            peak_pagefile_usage: 0,
        };
        let ok = unsafe { K32GetProcessMemoryInfo(handle, &mut counters, counters.cb) };
        if ok != 0 {
            let ws = ((counters.working_set_size as f64) / (1024.0 * 1024.0) * 100.0).round() / 100.0;
            let priv_mb = ((counters.pagefile_usage as f64) / (1024.0 * 1024.0) * 100.0).round() / 100.0;
            (ws, priv_mb)
        } else {
            (0.0, 0.0)
        }
    }

    pub fn current_rss_mb() -> f64 {
        let h = unsafe { GetCurrentProcess() };
        mem_for_handle(h).0
    }

    pub fn current_private_mb() -> f64 {
        let h = unsafe { GetCurrentProcess() };
        mem_for_handle(h).1
    }

    pub fn pid_rss_mb(pid: u32) -> Option<f64> {
        let h = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) };
        if h == 0 {
            return None;
        }
        let (mb, _) = mem_for_handle(h);
        unsafe { CloseHandle(h) };
        Some(mb)
    }

    pub fn trim_current_process() -> bool {
        let h = unsafe { GetCurrentProcess() };
        unsafe { SetProcessWorkingSetSize(h, usize::MAX, usize::MAX) != 0 }
    }

    pub fn trim_pid(pid: u32) -> bool {
        let h = unsafe {
            OpenProcess(
                PROCESS_SET_QUOTA | PROCESS_QUERY_INFORMATION | PROCESS_VM_READ,
                0,
                pid,
            )
        };
        if h == 0 {
            return false;
        }
        let ok = unsafe { SetProcessWorkingSetSize(h, usize::MAX, usize::MAX) != 0 };
        unsafe { CloseHandle(h) };
        ok
    }
}

#[cfg(not(target_os = "windows"))]
mod win_mem {
    pub fn current_rss_mb() -> f64 {
        0.0
    }
    pub fn current_private_mb() -> f64 {
        0.0
    }
    pub fn pid_rss_mb(_pid: u32) -> Option<f64> {
        None
    }
    pub fn trim_current_process() -> bool {
        false
    }
    pub fn trim_pid(_pid: u32) -> bool {
        false
    }
}

pub fn trim_all_processes(sidecar_pid: Option<u32>) -> MemoryTrimReport {
    let host_before = win_mem::current_rss_mb();
    let sidecar_before = sidecar_pid.and_then(win_mem::pid_rss_mb);

    let host_ok = win_mem::trim_current_process();
    let sidecar_ok = sidecar_pid.map(win_mem::trim_pid).unwrap_or(false);

    let host_after = win_mem::current_rss_mb();
    let sidecar_after = sidecar_pid.and_then(win_mem::pid_rss_mb);

    MemoryTrimReport {
        host_before_mb: host_before,
        host_after_mb: host_after,
        sidecar_before_mb: sidecar_before,
        sidecar_after_mb: sidecar_after,
        trimmed: host_ok || sidecar_ok,
    }
}

fn dir_size_bytes(path: &Path) -> u64 {
    let mut total: u64 = 0;
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_file() {
            total = total.saturating_add(meta.len());
        } else if meta.is_dir() {
            total = total.saturating_add(dir_size_bytes(&entry.path()));
        }
    }
    total
}

fn storage_cache() -> &'static Mutex<HashMap<String, (Instant, NativeStorageStats)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, NativeStorageStats)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

const STORAGE_CACHE_TTL: Duration = Duration::from_secs(30);

fn invalidate_storage_cache(data_dir: &Path) {
    let key = norm_slash(data_dir);
    if let Ok(mut g) = storage_cache().lock() {
        g.remove(&key);
    }
}

fn compute_storage(data_dir: Option<&Path>) -> NativeStorageStats {
    let Some(base) = data_dir else {
        return NativeStorageStats {
            runs_bytes: 0,
            logs_bytes: 0,
            memory_bytes: 0,
            total_bytes: 0,
        };
    };
    let key = norm_slash(base);
    if let Ok(g) = storage_cache().lock() {
        if let Some((ts, cached)) = g.get(&key) {
            if ts.elapsed() < STORAGE_CACHE_TTL {
                return cached.clone();
            }
        }
    }
    let runs = dir_size_bytes(&base.join("runs"));
    let logs = dir_size_bytes(&base.join("runs").join("logs"));
    let memory = dir_size_bytes(&base.join("memory"));
    let total_bytes = runs.saturating_add(memory);
    let stats = NativeStorageStats {
        runs_bytes: runs,
        logs_bytes: logs,
        memory_bytes: memory,
        total_bytes,
    };
    if let Ok(mut g) = storage_cache().lock() {
        if g.len() > 16 {
            g.clear();
        }
        g.insert(key, (Instant::now(), stats.clone()));
    }
    stats
}

pub fn collect_perf_stats(data_dir: Option<&str>, sidecar_pid: Option<u32>) -> NativePerfStats {
    let storage = compute_storage(data_dir.map(Path::new));
    NativePerfStats {
        host_pid: std::process::id(),
        host_rss_mb: win_mem::current_rss_mb(),
        host_private_mb: win_mem::current_private_mb(),
        sidecar_pid,
        sidecar_rss_mb: sidecar_pid.and_then(win_mem::pid_rss_mb),
        storage,
        engine: "rust-native",
    }
}

pub fn collect_perf_diagnostics_payload(
    data_dir: &Path,
    started_at_unix: f64,
    uptime_sec: f64,
    active_acp_sessions: usize,
    sse_subscribers: usize,
    bots_count: usize,
    lifecycle: ResourceLifecycleStats,
) -> PerfDiagnosticsPayload {
    let storage = compute_storage(Some(data_dir));
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    PerfDiagnosticsPayload {
        pid: std::process::id(),
        uptime_sec: (uptime_sec * 10.0).round() / 10.0,
        started_at: started_at_unix,
        rss_mb: win_mem::current_rss_mb(),
        private_mb: win_mem::current_private_mb(),
        threads,
        event_loop_lag_ms: 0.0,
        active_acp_sessions,
        sse_subscribers,
        bots_count,
        lifecycle,
        boot_metrics: BootMetrics {
            env_probe_ms: 0,
            create_app_ms: 0,
            ready_ms: 0,
        },
        storage,
        engine: "rust-native",
    }
}

pub fn cleanup_old_storage(data_dir: &str, days: u64) -> NativeCleanupReport {
    let safe_days = days.clamp(1, 365);
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(safe_days * 86_400))
        .unwrap_or(SystemTime::UNIX_EPOCH);

    let base = PathBuf::from(data_dir);
    invalidate_storage_cache(&base);
    let mut removed_items = 0usize;
    let mut freed_bytes = 0u64;

    // 1. Clean rotated log backups (*.log.*) older than cutoff
    let logs_dir = base.join("runs").join("logs");
    if let Ok(entries) = fs::read_dir(&logs_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.contains(".log.") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    if let Ok(modified) = meta.modified() {
                        if modified < cutoff {
                            let sz = meta.len();
                            if fs::remove_file(&p).is_ok() {
                                removed_items += 1;
                                freed_bytes = freed_bytes.saturating_add(sz);
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Clean old completed run directories older than cutoff
    let runs_dir = base.join("runs");
    if let Ok(entries) = fs::read_dir(&runs_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            // Only completed run directories (`run_<ts>_<id>`) are eligible. Never touch
            // persistent user assets such as `browser_profiles` (login sessions),
            // `_attachments`, `swarm_boards`, `migration_backups`, `worktrees`, `logs`.
            if !name.starts_with("run_") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    if let Ok(modified) = meta.modified() {
                        if modified < cutoff {
                            let sz = dir_size_bytes(&p);
                            if fs::remove_dir_all(&p).is_ok() {
                                removed_items += 1;
                                freed_bytes = freed_bytes.saturating_add(sz);
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Prune old embedded-browser screenshots (files only; never browser_profiles)
    let captures_dir = runs_dir.join("browser_captures");
    if let Ok(entries) = fs::read_dir(&captures_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with("cap_") || !name.ends_with(".png") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() && meta.modified().map(|m| m < cutoff).unwrap_or(false) {
                    let sz = meta.len();
                    if fs::remove_file(entry.path()).is_ok() {
                        removed_items += 1;
                        freed_bytes = freed_bytes.saturating_add(sz);
                    }
                }
            }
        }
    }

    NativeCleanupReport {
        ok: true,
        days: safe_days,
        removed_items,
        freed_bytes,
        engine: "rust-native",
    }
}

fn available_drives() -> Vec<String> {
    let mut drives = Vec::new();
    #[cfg(target_os = "windows")]
    {
        for letter in b'A'..=b'Z' {
            let drv = format!("{}:\\", letter as char);
            if Path::new(&drv).exists() {
                drives.push(format!("{}:/", letter as char));
            }
        }
    }
    drives
}

pub fn browse_fs(
    path_opt: Option<String>,
    fallback_dir: Option<&str>,
) -> Result<NativeFsBrowseResult, String> {
    browse_fs_filtered(path_opt, fallback_dir, "any", None)
}

pub fn browse_fs_filtered(
    path_opt: Option<String>,
    fallback_dir: Option<&str>,
    mode: &str,
    accept: Option<&[String]>,
) -> Result<NativeFsBrowseResult, String> {
    let mode_norm = mode.trim().to_lowercase();
    let accept_exts: HashSet<String> = accept
        .unwrap_or(&[])
        .iter()
        .filter_map(|e| {
            let t = e.trim().to_lowercase();
            if t.is_empty() {
                None
            } else if t.starts_with('.') {
                Some(t)
            } else {
                Some(format!(".{}", t))
            }
        })
        .collect();

    let target = match path_opt {
        Some(p) if !p.trim().is_empty() => PathBuf::from(p.trim()),
        _ => fallback_dir
            .map(PathBuf::from)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| PathBuf::from(".")),
    };

    let mut canonical = fs::canonicalize(&target).unwrap_or(target);
    if canonical.is_file() {
        if let Some(parent) = canonical.parent() {
            canonical = parent.to_path_buf();
        }
    }
    let read_iter = fs::read_dir(&canonical).map_err(|e| format!("无法读取目录: {}", e))?;

    let mut dirs = Vec::new();
    let mut files = Vec::new();
    for item in read_iter.flatten() {
        let p = item.path();
        let name = item.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name != ".agents" && name != ".gemini" {
            continue;
        }
        let Ok(meta) = item.metadata() else {
            continue;
        };
        if meta.is_dir() {
            dirs.push(NativeFsEntry {
                name,
                path: norm_slash(&p),
                kind: "dir",
                is_dir: true,
                ext: None,
                size: 0,
            });
        } else if mode_norm != "dir" {
            let ext_str = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| format!(".{}", e.to_lowercase()))
                .unwrap_or_default();
            if !accept_exts.is_empty() && !accept_exts.contains(&ext_str) {
                continue;
            }
            files.push(NativeFsEntry {
                name,
                path: norm_slash(&p),
                kind: "file",
                is_dir: false,
                ext: Some(ext_str),
                size: meta.len(),
            });
        }
    }

    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    dirs.truncate(120);
    files.truncate(150);
    dirs.extend(files);

    let parent = canonical.parent().map(norm_slash);
    Ok(NativeFsBrowseResult {
        current: norm_slash(&canonical),
        parent,
        drives: available_drives(),
        entries: dirs,
        engine: "rust-native",
    })
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn normalize_local_input_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".to_string());
    }
    let without_hash = trimmed.split('#').next().unwrap_or(trimmed).trim();
    let stripped = if let Some(rest) = without_hash
        .strip_prefix("file:///")
        .or_else(|| without_hash.strip_prefix("FILE:///"))
    {
        if cfg!(target_os = "windows") {
            rest.to_string()
        } else {
            format!("/{}", rest)
        }
    } else if let Some(rest) = without_hash
        .strip_prefix("file://")
        .or_else(|| without_hash.strip_prefix("FILE://"))
    {
        rest.to_string()
    } else {
        without_hash.to_string()
    };

    let mut decoded = percent_decode_utf8(&stripped);
    if cfg!(target_os = "windows") {
        // Strip Windows verbatim local-path prefix `\\?\` (returned by fs::canonicalize),
        // while keeping `\\?\UNC\...` blocked as a remote network path.
        if let Some(rest) = decoded.strip_prefix("\\\\?\\") {
            if !rest.to_ascii_uppercase().starts_with("UNC\\") {
                decoded = rest.to_string();
            }
        }
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
            decoded = decoded[1..].to_string();
        }
        // Reject remote UNC share paths (\\host\share or //host/share)
        if decoded.starts_with("\\\\") || decoded.starts_with("//") {
            return Err("不支持打开远程网络路径".to_string());
        }
    }
    Ok(decoded)
}

#[cfg(target_os = "windows")]
fn windows_clean_explorer_path(target: &Path) -> String {
    let s = target.to_string_lossy().replace('/', "\\");
    if let Some(rest) = s.strip_prefix("\\\\?\\") {
        if !rest.to_ascii_uppercase().starts_with("UNC\\") {
            return rest.to_string();
        }
    }
    s
}

#[cfg(target_os = "windows")]
fn windows_explorer_select_raw_arg(clean_win_path: &str) -> String {
    format!("/select,\"{}\"", clean_win_path)
}

#[cfg(target_os = "windows")]
fn windows_reveal_in_explorer(target: &Path, is_file: bool) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::process::CommandExt;

    let clean_win_path = windows_clean_explorer_path(target);
    if is_file {
        // Prefer Win32 Shell API (`SHOpenFolderAndSelectItems`) so spaces, commas `,`,
        // Chinese colons `：`, and Unicode filenames never break Explorer's CLI parser.
        let wide: Vec<u16> = std::ffi::OsStr::new(&clean_win_path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let shell_res = std::thread::spawn(move || -> Result<(), String> {
            #[link(name = "shell32")]
            extern "system" {
                fn ILCreateFromPathW(psz_path: *const u16) -> *mut std::ffi::c_void;
                fn SHOpenFolderAndSelectItems(
                    pidl_folder: *const std::ffi::c_void,
                    cidl: u32,
                    apidl: *const *const std::ffi::c_void,
                    dw_flags: u32,
                ) -> i32;
                fn ILFree(pidl: *mut std::ffi::c_void);
            }
            unsafe {
                let hr_init = windows::Win32::System::Com::CoInitializeEx(
                    None,
                    windows::Win32::System::Com::COINIT_APARTMENTTHREADED,
                );
                let pidl = ILCreateFromPathW(wide.as_ptr());
                if pidl.is_null() {
                    if hr_init.is_ok() {
                        windows::Win32::System::Com::CoUninitialize();
                    }
                    return Err("ILCreateFromPathW returned null".to_string());
                }
                let hr = SHOpenFolderAndSelectItems(pidl, 0, std::ptr::null(), 0);
                ILFree(pidl);
                if hr_init.is_ok() {
                    windows::Win32::System::Com::CoUninitialize();
                }
                if hr >= 0 {
                    Ok(())
                } else {
                    Err(format!("SHOpenFolderAndSelectItems failed: 0x{:08X}", hr as u32))
                }
            }
        })
        .join()
        .unwrap_or_else(|_| Err("shell reveal thread panicked".to_string()));
        if shell_res.is_ok() {
            return Ok(());
        }
        // Fallback: unquoted `/select,` + quoted path via `raw_arg`
        std::process::Command::new("explorer.exe")
            .raw_arg(windows_explorer_select_raw_arg(&clean_win_path))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("无法打开文件位置：{}", e))
    } else {
        std::process::Command::new("explorer.exe")
            .arg(&clean_win_path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("无法打开目录位置：{}", e))
    }
}

/// Normalizes a local filesystem path or `file:///` URI (stripping `#L...` line anchors
/// and percent-encoding) and safely reveals it in the OS file manager without ever
/// executing arbitrary files or binaries.
pub fn reveal_local_path(raw_path: &str, dry_run: bool) -> Result<Value, String> {
    reveal_local_path_with_cwd(None, None, raw_path, dry_run)
}

/// Same as `reveal_local_path`, additionally resolving relative paths (such as
/// `runs/<run_id>/artifacts/...`) against `base_dir` and registered projects when provided.
pub fn reveal_local_path_in(
    base_dir: Option<&Path>,
    raw_path: &str,
    dry_run: bool,
) -> Result<Value, String> {
    reveal_local_path_with_cwd(base_dir, None, raw_path, dry_run)
}

/// Same as `reveal_local_path_in`, preferring `cwd` (active thread/project/worktree root)
/// when resolving relative paths before falling back to `base_dir`, `base_dir/runs`, and
/// registered project roots.
fn resolve_local_path_candidate(
    base_dir: Option<&Path>,
    cwd: Option<&Path>,
    raw_path: &str,
) -> Result<(PathBuf, String), String> {
    let decoded = normalize_local_input_path(raw_path)?;
    let norm_cwd = cwd
        .and_then(|c| c.to_str())
        .and_then(|s| normalize_local_input_path(s).ok())
        .map(PathBuf::from)
        .filter(|p| p.is_dir());

    let raw_candidate = PathBuf::from(&decoded);
    let candidate = if raw_candidate.is_relative() {
        let mut resolved: Option<PathBuf> = None;
        if let Some(ref c) = norm_cwd {
            let p = c.join(&raw_candidate);
            if p.exists() {
                resolved = Some(p);
            }
        }
        if resolved.is_none() {
            if let Some(base) = base_dir {
                let direct = base.join(&raw_candidate);
                if direct.exists() {
                    resolved = Some(direct);
                } else {
                    let under_runs = base.join("runs").join(&raw_candidate);
                    if under_runs.exists() {
                        resolved = Some(under_runs);
                    } else {
                        for proj in crate::git::load_projects_registry(base) {
                            if let Some(ps) = proj.get("path").and_then(|v| v.as_str()) {
                                let pp = Path::new(ps).join(&raw_candidate);
                                if pp.exists() {
                                    resolved = Some(pp);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(found) = resolved {
            found
        } else if let Some(c) = norm_cwd
            .as_ref()
            .filter(|c| c.join(&raw_candidate).parent().map(|p| p.is_dir()).unwrap_or(false))
        {
            c.join(&raw_candidate)
        } else if raw_candidate.components().count() > 1 {
            let mut parent_hit: Option<PathBuf> = None;
            if let Some(base) = base_dir {
                for proj in crate::git::load_projects_registry(base) {
                    if let Some(ps) = proj.get("path").and_then(|v| v.as_str()) {
                        let pp = Path::new(ps).join(&raw_candidate);
                        if pp.parent().map(|p| p.is_dir()).unwrap_or(false) {
                            parent_hit = Some(pp);
                            break;
                        }
                    }
                }
            }
            parent_hit.unwrap_or_else(|| {
                base_dir
                    .map(|b| b.join(&raw_candidate))
                    .unwrap_or(raw_candidate)
            })
        } else {
            base_dir
                .map(|b| b.join(&raw_candidate))
                .unwrap_or(raw_candidate)
        }
    } else {
        raw_candidate
    };
    Ok((candidate, decoded))
}

pub fn reveal_local_path_with_cwd(
    base_dir: Option<&Path>,
    cwd: Option<&Path>,
    raw_path: &str,
    dry_run: bool,
) -> Result<Value, String> {
    let (candidate, decoded) = resolve_local_path_candidate(base_dir, cwd, raw_path)?;
    let (target, kind, fallback_parent) = if let Ok(meta) = fs::metadata(&candidate) {
        let canon = fs::canonicalize(&candidate).unwrap_or(candidate);
        (canon, if meta.is_dir() { "dir" } else { "file" }, false)
    } else if let Some(parent) = candidate.parent().filter(|p| p.is_dir()) {
        let canon = fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        (canon, "dir", true)
    } else {
        return Err(format!("路径不存在：{}", decoded));
    };

    let display = norm_slash(&target);
    if dry_run {
        return Ok(json!({
            "ok": true,
            "path": display,
            "kind": kind,
            "fallback_parent": fallback_parent,
            "simulated": true,
        }));
    }

    #[cfg(target_os = "windows")]
    windows_reveal_in_explorer(&target, kind == "file")?;

    #[cfg(not(target_os = "windows"))]
    {
        let spawn_res = if cfg!(target_os = "macos") {
            let mut cmd = std::process::Command::new("open");
            if kind == "file" {
                cmd.arg("-R");
            }
            cmd.arg(&target)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
        } else {
            let dir_to_open = if kind == "dir" {
                target.as_path()
            } else {
                target.parent().unwrap_or(target.as_path())
            };
            std::process::Command::new("xdg-open")
                .arg(dir_to_open)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
        };
        spawn_res.map_err(|e| format!("无法打开文件位置：{}", e))?;
    }

    Ok(json!({
        "ok": true,
        "path": display,
        "kind": kind,
        "fallback_parent": fallback_parent,
    }))
}

const BLOCKED_OPEN_EXECUTABLE_EXTS: &[&str] = &[
    "exe", "msi", "msp", "mst", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf",
    "wsh", "scr", "com", "pif", "reg", "hta", "cpl", "msc", "jar", "dll", "sys", "drv", "ocx",
    "lnk", "url", "scf", "inf", "sh", "bash", "zsh", "command", "app", "dmg", "pkg", "run", "bin",
    "appimage", "deb", "rpm",
];

#[cfg(target_os = "windows")]
fn windows_open_with_default_app(target: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: isize,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    let clean_win_path = windows_clean_explorer_path(target);
    let op_wide: Vec<u16> = std::ffi::OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let file_wide: Vec<u16> = std::ffi::OsStr::new(&clean_win_path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let ret = unsafe {
        ShellExecuteW(
            0,
            op_wide.as_ptr(),
            file_wide.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1, // SW_SHOWNORMAL
        )
    };
    if ret > 32 {
        Ok(())
    } else {
        Err(format!("无法使用系统默认程序打开文件（ShellExecuteW 返回 {}）", ret))
    }
}

/// Safely opens an existing local non-executable file (or directory) with the OS default
/// application. Blocks executable/script extensions to prevent accidental code execution.
pub fn open_local_path_with_cwd(
    base_dir: Option<&Path>,
    cwd: Option<&Path>,
    raw_path: &str,
    dry_run: bool,
) -> Result<Value, String> {
    let (candidate, decoded) = resolve_local_path_candidate(base_dir, cwd, raw_path)?;
    let meta = fs::metadata(&candidate).map_err(|_| format!("文件不存在：{}", decoded))?;
    let target = fs::canonicalize(&candidate).unwrap_or(candidate);
    let kind = if meta.is_dir() { "dir" } else { "file" };

    if kind == "file" {
        if let Some(ext) = target.extension().and_then(|e| e.to_str()) {
            let low = ext.to_ascii_lowercase();
            if BLOCKED_OPEN_EXECUTABLE_EXTS.contains(&low.as_str()) {
                return Err(
                    "出于安全限制，不允许直接运行可执行文件或脚本，请使用「在文件夹中显示」"
                        .to_string(),
                );
            }
        }
    }

    let display = norm_slash(&target);
    if dry_run {
        return Ok(json!({
            "ok": true,
            "path": display,
            "kind": kind,
            "simulated": true,
        }));
    }

    #[cfg(target_os = "windows")]
    windows_open_with_default_app(&target)?;

    #[cfg(not(target_os = "windows"))]
    {
        let bin = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(bin)
            .arg(&target)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("无法使用系统默认程序打开文件：{}", e))?;
    }

    Ok(json!({
        "ok": true,
        "path": display,
        "kind": kind,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browse_fs_respects_mode_and_accept_filters() {
        let dir = std::env::temp_dir().join(format!("ade_fs_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("alpha.csv"), "a,b\n").unwrap();
        fs::write(dir.join("beta.md"), "# md\n").unwrap();

        let only_dirs =
            browse_fs_filtered(Some(dir.to_string_lossy().to_string()), None, "dir", None)
                .unwrap();
        assert_eq!(only_dirs.entries.len(), 1);
        assert_eq!(only_dirs.entries[0].kind, "dir");
        assert!(only_dirs.entries[0].is_dir);

        let only_csv = browse_fs_filtered(
            Some(dir.to_string_lossy().to_string()),
            None,
            "file",
            Some(&["csv".to_string()]),
        )
        .unwrap();
        assert!(only_csv.entries.iter().any(|e| e.name == "alpha.csv" && e.kind == "file"));
        assert!(!only_csv.entries.iter().any(|e| e.name == "beta.md"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn perf_diagnostics_payload_matches_frontend_contract() {
        let dir = std::env::temp_dir().join(format!("ade_perf_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs").join("logs")).unwrap();
        let p = collect_perf_diagnostics_payload(
            &dir,
            100.0,
            12.34,
            2,
            3,
            4,
            ResourceLifecycleStats::default(),
        );
        let v = serde_json::to_value(p).unwrap();
        for key in [
            "pid",
            "uptime_sec",
            "started_at",
            "rss_mb",
            "private_mb",
            "threads",
            "event_loop_lag_ms",
            "active_acp_sessions",
            "sse_subscribers",
            "bots_count",
            "boot_metrics",
            "storage",
            "lifecycle",
        ] {
            assert!(v.get(key).is_some(), "missing key: {}", key);
        }
        assert_eq!(v["_engine"], "rust-native");
        assert_eq!(v["bots_count"], 4);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reveal_local_path_parses_file_uri_cjk_and_line_anchors_safely() {
        let dir = std::env::temp_dir().join(format!("ade_reveal_{}", uuid::Uuid::new_v4().simple()));
        let sub = dir.join("标准库");
        fs::create_dir_all(&sub).unwrap();
        let f = sub.join("修改日志.md");
        fs::write(&f, "# log\n").unwrap();

        let uri = format!("file:///{}#L12-L34", norm_slash(&f).replace(' ', "%20"));
        let res = reveal_local_path(&uri, true).unwrap();
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["kind"], json!("file"));
        assert_eq!(res["fallback_parent"], json!(false));
        assert!(res["path"].as_str().unwrap().ends_with("修改日志.md"));

        // Non-existent sibling falls back to revealing existing parent directory
        let missing = sub.join("missing_file.txt");
        let res_parent = reveal_local_path(&missing.to_string_lossy(), true).unwrap();
        assert_eq!(res_parent["kind"], json!("dir"));
        assert_eq!(res_parent["fallback_parent"], json!(true));

        // Windows verbatim `\\?\` prefix from fs::canonicalize MUST be accepted (not rejected as UNC)
        if cfg!(target_os = "windows") {
            let canon = fs::canonicalize(&f).unwrap();
            let verbatim = canon.to_string_lossy().to_string();
            let res_verbatim = reveal_local_path(&verbatim, true).unwrap();
            assert_eq!(res_verbatim["ok"], json!(true));
            assert_eq!(res_verbatim["kind"], json!("file"));
            assert!(reveal_local_path(r"\\remote-host\share\file.txt", true).is_err());
        }

        // Relative artifact path under `runs/<run_id>/...` resolves via base_dir/runs/
        let run_dir = dir.join("runs").join("run_demo_01");
        fs::create_dir_all(&run_dir).unwrap();
        fs::write(run_dir.join("report.md"), "# ok\n").unwrap();
        let res_rel = reveal_local_path_in(Some(&dir), "run_demo_01/report.md", true).unwrap();
        assert_eq!(res_rel["ok"], json!(true));
        assert_eq!(res_rel["kind"], json!("file"));
        assert!(res_rel["path"].as_str().unwrap().ends_with("run_demo_01/report.md"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reveal_local_path_resolves_relative_project_paths_with_spaces_and_cjk() {
        let base = std::env::temp_dir().join(format!("ade_reveal_proj_{}", uuid::Uuid::new_v4().simple()));
        let data_dir = base.join("data");
        let proj_dir = base.join("FTreport");
        let backup_dir = proj_dir.join("backup_20261229");
        let other_dir = base.join("other_proj");
        fs::create_dir_all(data_dir.join("registry")).unwrap();
        fs::create_dir_all(&backup_dir).unwrap();
        fs::create_dir_all(&other_dir).unwrap();

        let rel_name = "backup_20261229/附件2：示例测试功能说明V0.3.docx";
        let target_file = proj_dir.join("backup_20261229").join("附件2：示例测试功能说明V0.3.docx");
        fs::write(&target_file, b"PK\x03\x04dummy").unwrap();

        let projects_json = json!({
            "projects": [
                { "id": "proj_ft", "name": "FTreport", "path": norm_slash(&proj_dir) }
            ]
        });
        fs::write(
            data_dir.join("registry").join("projects.json"),
            serde_json::to_string_pretty(&projects_json).unwrap(),
        )
        .unwrap();

        // 1. Resolves via explicit cwd
        let res_cwd = reveal_local_path_with_cwd(Some(&data_dir), Some(&proj_dir), rel_name, true).unwrap();
        assert_eq!(res_cwd["ok"], json!(true));
        assert_eq!(res_cwd["kind"], json!("file"));
        assert_eq!(res_cwd["fallback_parent"], json!(false));
        assert!(res_cwd["path"].as_str().unwrap().ends_with(rel_name));

        // 2. Resolves via registered projects.json when cwd is None or unrelated
        let res_reg = reveal_local_path_with_cwd(Some(&data_dir), Some(&other_dir), rel_name, true).unwrap();
        assert_eq!(res_reg["ok"], json!(true));
        assert_eq!(res_reg["kind"], json!("file"));
        assert_eq!(res_reg["fallback_parent"], json!(false));
        assert!(res_reg["path"].as_str().unwrap().ends_with(rel_name));

        // 3. Windows Explorer `/select,` formatting keeps `/select,` unquoted and quotes path
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                windows_explorer_select_raw_arg(r"D:\Reports\附件2：示例测试功能说明V0.3.docx"),
                "/select,\"D:\\Reports\\附件2：示例测试功能说明V0.3.docx\""
            );
            assert_eq!(
                windows_clean_explorer_path(Path::new(r"\\?\D:\Reports\附件2：示例测试功能说明V0.3.docx")),
                r"D:\Reports\附件2：示例测试功能说明V0.3.docx"
            );
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn open_local_path_opens_safe_files_and_blocks_executables() {
        let dir = std::env::temp_dir().join(format!("ade_open_{}", uuid::Uuid::new_v4().simple()));
        let sub = dir.join("文档 目录");
        fs::create_dir_all(&sub).unwrap();

        let json_file = sub.join("03.json");
        let md_file = sub.join("说明.md");
        let webp_file = sub.join("03-optics-vial-slider.webp");
        fs::write(&json_file, r#"{"ok":true}"#).unwrap();
        fs::write(&md_file, "# title\n").unwrap();
        fs::write(&webp_file, b"RIFF0000WEBP").unwrap();

        // 1. Safe file:/// URI with spaces, CJK, and line anchor succeeds in dry_run
        let uri = format!("file:///{}#L12-L20", norm_slash(&md_file).replace(' ', "%20"));
        let res_md = open_local_path_with_cwd(None, None, &uri, true).unwrap();
        assert_eq!(res_md["ok"], json!(true));
        assert_eq!(res_md["kind"], json!("file"));
        assert_eq!(res_md["simulated"], json!(true));
        assert!(res_md["path"].as_str().unwrap().ends_with("说明.md"));

        // 2. Relative path against explicit cwd succeeds for .json and .webp
        let res_json = open_local_path_with_cwd(None, Some(&sub), "03.json", true).unwrap();
        assert_eq!(res_json["ok"], json!(true));
        let res_webp =
            open_local_path_with_cwd(None, Some(&sub), "03-optics-vial-slider.webp", true).unwrap();
        assert_eq!(res_webp["ok"], json!(true));

        // 3. Missing file returns error (no fallback_parent)
        assert!(open_local_path_with_cwd(None, Some(&sub), "missing.json", true).is_err());

        // 4. Executable & script extensions are strictly blocked
        for name in ["tool.exe", "run.bat", "script.ps1", "launch.cmd", "patch.reg", "build.sh"] {
            let fp = sub.join(name);
            fs::write(&fp, "echo hi").unwrap();
            let err = open_local_path_with_cwd(None, Some(&sub), name, true).unwrap_err();
            assert!(
                err.contains("安全限制"),
                "expected security block for {}, got: {}",
                name,
                err
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
