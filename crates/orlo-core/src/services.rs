//! Native OS services: Win32 working-set trim, perf diagnostics, storage cleanup, and FS browse.

use crate::paths::norm_slash;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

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

/// Full FastAPI-compatible `PerfDiagnosticsPayload` returned by `GET /api/diagnostics/perf`.
#[derive(Debug, Serialize)]
pub struct PerfDiagnosticsPayload {
    pub pid: u32,
    pub uptime_sec: f64,
    pub started_at: f64,
    pub rss_mb: f64,
    pub threads: usize,
    pub event_loop_lag_ms: f64,
    pub active_acp_sessions: usize,
    pub sse_subscribers: usize,
    pub bots_count: usize,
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

    fn rss_for_handle(handle: isize) -> f64 {
        if handle == 0 {
            return 0.0;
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
            ((counters.working_set_size as f64) / (1024.0 * 1024.0) * 100.0).round() / 100.0
        } else {
            0.0
        }
    }

    pub fn current_rss_mb() -> f64 {
        let h = unsafe { GetCurrentProcess() };
        rss_for_handle(h)
    }

    pub fn pid_rss_mb(pid: u32) -> Option<f64> {
        let h = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) };
        if h == 0 {
            return None;
        }
        let mb = rss_for_handle(h);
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

fn compute_storage(data_dir: Option<&Path>) -> NativeStorageStats {
    let (runs_bytes, logs_bytes, memory_bytes) = if let Some(base) = data_dir {
        let runs = dir_size_bytes(&base.join("runs"));
        let logs = dir_size_bytes(&base.join("runs").join("logs"));
        let memory = dir_size_bytes(&base.join("memory"));
        (runs, logs, memory)
    } else {
        (0, 0, 0)
    };
    let total_bytes = runs_bytes.saturating_add(memory_bytes);
    NativeStorageStats {
        runs_bytes,
        logs_bytes,
        memory_bytes,
        total_bytes,
    }
}

pub fn collect_perf_stats(data_dir: Option<&str>, sidecar_pid: Option<u32>) -> NativePerfStats {
    let storage = compute_storage(data_dir.map(Path::new));
    NativePerfStats {
        host_pid: std::process::id(),
        host_rss_mb: win_mem::current_rss_mb(),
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
        threads,
        event_loop_lag_ms: 0.0,
        active_acp_sessions,
        sse_subscribers,
        bots_count,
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
            if name == "logs" || name == "memory" || name == "worktrees" || name.starts_with('.') {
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
        let p = collect_perf_diagnostics_payload(&dir, 100.0, 12.34, 2, 3, 4);
        let v = serde_json::to_value(p).unwrap();
        for key in [
            "pid",
            "uptime_sec",
            "started_at",
            "rss_mb",
            "threads",
            "event_loop_lag_ms",
            "active_acp_sessions",
            "sse_subscribers",
            "bots_count",
            "boot_metrics",
            "storage",
        ] {
            assert!(v.get(key).is_some(), "missing key: {}", key);
        }
        assert_eq!(v["_engine"], "rust-native");
        assert_eq!(v["bots_count"], 4);
        let _ = fs::remove_dir_all(&dir);
    }
}
