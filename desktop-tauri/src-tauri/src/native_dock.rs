//! Declarative native OS external-window docking & input-lock host for Desktop Tauri.
//!
//! Pure Rust with zero extra Cargo dependencies and zero hardcoded plugin/app names:
//! - Reads each enabled plugin's `native_dock` specification from merged plugin config
//!   (`registry/tools.json` + `registry/local.overrides.json`) via `orlo_core::mcp::load_tools_merged`.
//! - Never accepts raw executable paths from frontend JS; every command is strictly scoped
//!   to an enabled `plugin_id` with a validated `NativeDockSpec`.
//! - Uses `GetClientRect` viewport-to-physical mapping + post-`SetWindowPos` DWM extended frame
//!   correction for 0px slot alignment across DPI scaling & WebView zoom levels.
//! - Uses non-blocking `SendMessageTimeoutW(WM_GETMINMAXINFO)` candidate ranking so multi-window
//!   apps pick a window that actually fits the split pane (or spawn a fresh window via validated
//!   `launch_args` such as `--new-window`), with graceful `side_snap` magnetic fallback when the
//!   split pane is narrower than the target app's minimum width.
//! - Supports OS-level input lock (`EnableWindow(hwnd, FALSE)`) and always restores input &
//!   ownership cleanly on detach, plugin switch, window destroy, or app exit.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use tauri::{AppHandle, Manager};

/// Cached HWND of the Tauri `"main"` window so worker threads never have to block on the UI
/// event loop (`window_getter!`) just to read the owner handle or DPI scale factor.
static MAIN_OWNER_HWND: AtomicIsize = AtomicIsize::new(0);

/// Records the main window's HWND once on the UI thread during Tauri `setup()`.
pub fn register_main_owner_hwnd(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        if let Some(win) = app.get_window("main") {
            if let Ok(hwnd) = win.hwnd() {
                let raw = hwnd.0 as isize;
                MAIN_OWNER_HWND.store(raw, Ordering::Release);
                orlo_core::desktop_use::register_protected_hwnd(raw);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

/// Serializes every native-window-dock Win32 operation and keeps it OFF the Tauri UI thread.
///
/// The docked external window (e.g. ego.exe) is an *owned* window of the Studio main window, so
/// its input queue is attached to our UI thread. Cross-process `SetWindowPos` / `ShowWindow` /
/// `EnableWindow` / `SetWindowLongPtr(GWLP_HWNDPARENT)` calls send synchronous messages; if the
/// UI thread ever blocks (e.g. waiting on the dock state lock held by a worker that is itself
/// waiting for the UI thread to pump a sent message) the whole app freezes ("未响应").
pub fn native_op_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Runs a (potentially blocking) native dock operation on the blocking pool, serialized by
/// [`native_op_lock`], so the UI thread is never the one blocked on Win32 cross-process sends.
pub async fn run_serialized<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let _guard = native_op_lock().lock().await;
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("原生窗口操作线程异常: {}", e))
}

/// Fire-and-forget variant for synchronous call sites on the UI thread (window events).
pub fn spawn_serialized<F>(f: F)
where
    F: FnOnce() + Send + 'static,
{
    tauri::async_runtime::spawn(async move {
        let _ = run_serialized(f).await;
    });
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LogicalRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub viewport_width: Option<f64>,
    pub viewport_height: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct NativeDockSpec {
    #[serde(default)]
    pub exe_names: Vec<String>,
    #[serde(default)]
    pub window_classes: Vec<String>,
    #[serde(default)]
    pub env_exe_vars: Vec<String>,
    #[serde(default)]
    pub env_cli_vars: Vec<String>,
    #[serde(default)]
    pub exe_path: Option<String>,
    #[serde(default)]
    pub cli_path: Option<String>,
    #[serde(default)]
    pub search_subpaths: Vec<String>,
    #[serde(default)]
    pub cli_subpaths: Vec<String>,
    #[serde(default)]
    pub cli_versioned_parent: Option<String>,
    #[serde(default)]
    pub cli_exe_name: Option<String>,
    #[serde(default)]
    pub launch_args: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CandidateWindow {
    pub hwnd: isize,
    pub iconic: bool,
    pub min_vis_w: i32,
    pub min_vis_h: i32,
}

#[derive(Debug, Clone, Default)]
pub struct CandidateSelection {
    pub best_fitting: Option<isize>,
    pub best_oversized: Option<isize>,
    pub all_existing_hwnds: HashSet<isize>,
}

#[derive(Debug, Clone)]
struct DockGeometryResult {
    dock_mode: String,
    clamped: bool,
    min_width: Option<i32>,
    min_height: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SavedOwnerRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct NativeHostFitResult {
    pub expanded: bool,
    pub added_width_logical: i32,
    pub work_area_capped: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParkedWindow {
    pub hwnd: isize,
    pub launched_by_us: bool,
}

#[derive(Debug)]
struct DockInner {
    active_plugin_id: Option<String>,
    hwnd: Option<isize>,
    launched_by_us: bool,
    rect: Option<LogicalRect>,
    visible: bool,
    locked: bool,
    dock_mode: String,
    clamped: bool,
    min_width: Option<i32>,
    min_height: Option<i32>,
    fresh_spawn_attempted_for: Option<String>,
    saved_owner_rect: Option<SavedOwnerRect>,
    saved_owner_plugin_id: Option<String>,
    parked_hwnds: HashMap<String, ParkedWindow>,
    /// Bumped on every detach / detach_all so an in-flight attach (which may wait seconds for
    /// the target app window to appear) can detect it was cancelled and never dock afterwards.
    attach_epoch: u64,
}

impl Default for DockInner {
    fn default() -> Self {
        Self {
            active_plugin_id: None,
            hwnd: None,
            launched_by_us: false,
            rect: None,
            visible: false,
            locked: false,
            dock_mode: "inside".to_string(),
            clamped: false,
            min_width: None,
            min_height: None,
            fresh_spawn_attempted_for: None,
            saved_owner_rect: None,
            saved_owner_plugin_id: None,
            parked_hwnds: HashMap::new(),
            attach_epoch: 0,
        }
    }
}

impl DockInner {
    /// Clears active-dock fields after the target HWND was found destroyed.
    fn clear_invalid_active(&mut self) {
        self.hwnd = None;
        self.active_plugin_id = None;
        self.visible = false;
        self.locked = false;
        self.dock_mode = "inside".to_string();
        self.clamped = false;
        self.min_width = None;
        self.min_height = None;
    }

    fn apply_geom(&mut self, geom: DockGeometryResult) {
        self.dock_mode = geom.dock_mode;
        self.clamped = geom.clamped;
        self.min_width = geom.min_width;
        self.min_height = geom.min_height;
    }

    fn reset_active_fields(&mut self) {
        self.active_plugin_id = None;
        self.hwnd = None;
        self.launched_by_us = false;
        self.visible = false;
        self.locked = false;
        self.dock_mode = "inside".to_string();
        self.clamped = false;
        self.min_width = None;
        self.min_height = None;
        self.fresh_spawn_attempted_for = None;
    }

    fn take_saved_owner_rect_for(&mut self, plugin_id: Option<&str>) -> Option<SavedOwnerRect> {
        let should_take = match plugin_id {
            Some(pid) => self.saved_owner_plugin_id.as_deref() == Some(pid),
            None => self.saved_owner_rect.is_some(),
        };
        if should_take {
            self.saved_owner_plugin_id = None;
            self.saved_owner_rect.take()
        } else {
            None
        }
    }

    /// Parks the active docked window into `parked_hwnds` (Option A hide-on-collapse) and returns
    /// `(detached_pid, hwnd_to_park, owner_rect_to_restore)`.
    fn park_active_window(
        &mut self,
        plugin_id: Option<&str>,
    ) -> (Option<String>, Option<isize>, Option<SavedOwnerRect>) {
        let matches_active = match plugin_id {
            Some(pid) => self.active_plugin_id.as_deref() == Some(pid),
            None => self.hwnd.is_some() || self.active_plugin_id.is_some(),
        };
        if matches_active {
            let pid = self.active_plugin_id.take();
            let hwnd = self.hwnd.take();
            let launched = self.launched_by_us;
            let owner_rect = self.saved_owner_rect.take();
            self.saved_owner_plugin_id = None;
            self.reset_active_fields();
            if let (Some(ref p), Some(h)) = (&pid, hwnd) {
                self.parked_hwnds.insert(
                    p.clone(),
                    ParkedWindow {
                        hwnd: h,
                        launched_by_us: launched,
                    },
                );
            }
            (pid, hwnd, owner_rect)
        } else {
            let owner_rect = self.take_saved_owner_rect_for(plugin_id);
            (None, None, owner_rect)
        }
    }

    /// Pops out either the active docked window OR a previously parked window for `plugin_id`
    /// as a standalone visible desktop window, removing any parked entry.
    fn pop_out_window(
        &mut self,
        plugin_id: Option<&str>,
    ) -> (Option<String>, Option<isize>, Option<SavedOwnerRect>) {
        let matches_active = match plugin_id {
            Some(pid) => self.active_plugin_id.as_deref() == Some(pid),
            None => self.hwnd.is_some() || self.active_plugin_id.is_some(),
        };
        if matches_active {
            let pid = self.active_plugin_id.take();
            let hwnd = self.hwnd.take();
            let owner_rect = self.saved_owner_rect.take();
            self.saved_owner_plugin_id = None;
            if let Some(ref p) = pid {
                self.parked_hwnds.remove(p);
            }
            self.reset_active_fields();
            return (pid, hwnd, owner_rect);
        }
        if let Some(pid) = plugin_id {
            let parked = self.parked_hwnds.remove(pid);
            let owner_rect = self.take_saved_owner_rect_for(Some(pid));
            if let Some(p) = parked {
                return (Some(pid.to_string()), Some(p.hwnd), owner_rect);
            }
            return (None, None, owner_rect);
        }
        let owner_rect = self.take_saved_owner_rect_for(None);
        if let Some(first_key) = self.parked_hwnds.keys().next().cloned() {
            if let Some(p) = self.parked_hwnds.remove(&first_key) {
                return (Some(first_key), Some(p.hwnd), owner_rect);
            }
        }
        (None, None, owner_rect)
    }

    fn take_parked_for_reattach(&mut self, plugin_id: &str) -> Option<ParkedWindow> {
        self.parked_hwnds.remove(plugin_id)
    }

    fn drain_all_for_exit(&mut self) -> (Option<isize>, Vec<ParkedWindow>, Option<SavedOwnerRect>) {
        let active_hwnd = self.hwnd.take();
        let owner_rect = self.saved_owner_rect.take();
        self.saved_owner_plugin_id = None;
        self.reset_active_fields();
        let parked: Vec<ParkedWindow> = self
            .parked_hwnds
            .drain()
            .map(|(_, p)| p)
            .filter(|p| Some(p.hwnd) != active_hwnd)
            .collect();
        (active_hwnd, parked, owner_rect)
    }
}

#[derive(Default)]
pub struct NativeDockState {
    inner: Mutex<DockInner>,
}

impl NativeDockState {
    /// Poison-tolerant lock. NEVER hold this guard across Win32 calls on foreign windows.
    fn lock(&self) -> MutexGuard<'_, DockInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct NativeWindowDockStatus {
    pub plugin_id: String,
    pub supported: bool,
    pub installed: bool,
    pub exe_found: bool,
    pub cli_found: bool,
    pub running: bool,
    pub docked: bool,
    pub visible: bool,
    pub locked: bool,
    pub hwnd: Option<isize>,
    pub dock_mode: String,
    pub clamped: bool,
    pub min_width: Option<i32>,
    pub min_height: Option<i32>,
}

/// Computes exact `(sx, sy)` scale factors mapping CSS viewport coordinates to Win32 physical
/// client pixels using `GetClientRect(owner)`, falling back cleanly to `fallback_scale` when
/// viewport dimensions are omitted or non-positive.
pub fn compute_viewport_scales(
    rect: LogicalRect,
    client_w: i32,
    client_h: i32,
    fallback_scale: f64,
) -> (f64, f64) {
    let safe_fallback = if fallback_scale.is_finite() && fallback_scale > 0.0 {
        fallback_scale
    } else {
        1.0
    };
    let sx = match rect.viewport_width {
        Some(vw) if vw.is_finite() && vw > 1.0 && client_w > 1 => (client_w as f64) / vw,
        _ => safe_fallback,
    };
    let sy = match rect.viewport_height {
        Some(vh) if vh.is_finite() && vh > 1.0 && client_h > 1 => (client_h as f64) / vh,
        _ => safe_fallback,
    };
    (sx, sy)
}

/// Maps a CSS `LogicalRect` to physical screen coordinates `(px, py, pw, ph, sx, sy)`.
pub fn map_logical_rect_to_physical(
    rect: LogicalRect,
    origin_x: i32,
    origin_y: i32,
    client_w: i32,
    client_h: i32,
    fallback_scale: f64,
) -> (i32, i32, i32, i32, f64, f64) {
    let (sx, sy) = compute_viewport_scales(rect, client_w, client_h, fallback_scale);
    let px = origin_x + (rect.x * sx).round() as i32;
    let py = origin_y + (rect.y * sy).round() as i32;
    let pw = (rect.width * sx).round().max(120.0) as i32;
    let ph = (rect.height * sy).round().max(120.0) as i32;
    (px, py, pw, ph, sx, sy)
}

/// Computes the expanded physical host window horizontal bounds within the monitor work area.
/// Returns `(new_left, new_w, added_px, work_area_capped)` without ever shrinking the window
/// or overflowing `[work_left, work_right]`.
pub fn compute_host_expansion_rect(
    cur_left: i32,
    cur_top: i32,
    cur_right: i32,
    cur_bottom: i32,
    extra_px: i32,
    work_left: i32,
    work_right: i32,
) -> (i32, i32, i32, bool) {
    let _ = (cur_top, cur_bottom);
    let cur_w = (cur_right - cur_left).max(0);
    let work_w = (work_right - work_left).max(0);
    let req_extra = extra_px.max(0);
    if req_extra == 0 {
        return (cur_left, cur_w, 0, false);
    }
    let max_w = work_w.max(cur_w);
    let target_w = cur_w.saturating_add(req_extra).min(max_w);
    let added_px = (target_w - cur_w).max(0);
    let work_area_capped = target_w < cur_w.saturating_add(req_extra);
    let new_left = if added_px > 0 {
        cur_left
            .min((work_right - target_w).max(work_left))
            .max(work_left)
    } else {
        cur_left
    };
    (new_left, target_w, added_px, work_area_capped)
}

/// Scores candidate windows for a desired physical slot `(desired_pw, desired_ph)`:
/// 1. Visible windows that fit (`min_vis_w <= desired_pw + 16 && min_vis_h <= desired_ph + 16`),
///    keeping `preferred_hwnd` if it fits, else picking the smallest `min_vis_w`.
/// 2. Minimized (`iconic`) windows that fit (same tie-break).
/// 3. Tracks `best_oversized` (preferring visible, then `preferred_hwnd`, then smallest `min_vis_w`)
///    and `all_existing_hwnds` so `--new-window` spawning can detect newly created windows.
pub fn rank_target_candidates(
    candidates: &[CandidateWindow],
    desired_pw: i32,
    desired_ph: i32,
    preferred_hwnd: Option<isize>,
) -> CandidateSelection {
    let mut sel = CandidateSelection::default();
    let mut vis_fit: Vec<CandidateWindow> = Vec::new();
    let mut ico_fit: Vec<CandidateWindow> = Vec::new();
    let mut vis_over: Vec<CandidateWindow> = Vec::new();
    let mut ico_over: Vec<CandidateWindow> = Vec::new();

    for &c in candidates {
        sel.all_existing_hwnds.insert(c.hwnd);
        let fits = c.min_vis_w <= desired_pw + 16 && c.min_vis_h <= desired_ph + 16;
        match (c.iconic, fits) {
            (false, true) => vis_fit.push(c),
            (true, true) => ico_fit.push(c),
            (false, false) => vis_over.push(c),
            (true, false) => ico_over.push(c),
        }
    }

    let pick_best = |bucket: &[CandidateWindow]| -> Option<isize> {
        if bucket.is_empty() {
            return None;
        }
        if let Some(pref) = preferred_hwnd {
            if bucket.iter().any(|c| c.hwnd == pref) {
                return Some(pref);
            }
        }
        bucket
            .iter()
            .min_by_key(|c| (c.min_vis_w, c.min_vis_h))
            .map(|c| c.hwnd)
    };

    sel.best_fitting = pick_best(&vis_fit).or_else(|| pick_best(&ico_fit));
    sel.best_oversized = pick_best(&vis_over).or_else(|| pick_best(&ico_over));
    sel
}

fn is_valid_plugin_id(raw: &str) -> bool {
    let tid = raw.trim();
    !tid.is_empty()
        && tid != "orlo-runtime"
        && tid.len() <= 64
        && !tid.starts_with('.')
        && !tid.contains("..")
        && tid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn is_valid_bare_filename(raw: &str) -> bool {
    let s = raw.trim();
    !s.is_empty()
        && s != "."
        && s != ".."
        && !s.contains('/')
        && !s.contains('\\')
        && !s.contains(':')
        && !s.contains('\0')
}

fn is_safe_relative_subpath(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() || s.contains('\0') || s.starts_with('/') || s.starts_with('\\') || s.contains(':')
    {
        return false;
    }
    let p = Path::new(s);
    if p.is_absolute() {
        return false;
    }
    for comp in p.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    true
}

fn is_valid_env_var_name(raw: &str) -> bool {
    let s = raw.trim();
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn join_validated_subpath(root: &Path, subpath: &str) -> PathBuf {
    let mut out = root.to_path_buf();
    for seg in subpath
        .trim()
        .split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != ".")
    {
        out.push(seg);
    }
    out
}

fn path_matches_allowed_names(path: &Path, allowed_lower: &[String]) -> bool {
    if allowed_lower.is_empty() {
        return true;
    }
    let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let low = fname.to_ascii_lowercase();
    allowed_lower.iter().any(|n| n == &low)
}

fn path_has_parent_traversal(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

impl NativeDockSpec {
    pub fn validate(&self) -> Result<(), String> {
        if self.exe_names.is_empty() {
            return Err("native_dock.exe_names 不能为空".to_string());
        }
        for name in &self.exe_names {
            if !is_valid_bare_filename(name) {
                return Err(format!("非法的 native_dock.exe_names 条目: {}", name));
            }
        }
        if let Some(ref cli_name) = self.cli_exe_name {
            if !cli_name.trim().is_empty() && !is_valid_bare_filename(cli_name) {
                return Err(format!("非法的 native_dock.cli_exe_name: {}", cli_name));
            }
        }
        for cls in &self.window_classes {
            if cls.trim().is_empty() || cls.contains('\0') {
                return Err("非法的 native_dock.window_classes 条目".to_string());
            }
        }
        for var in self.env_exe_vars.iter().chain(self.env_cli_vars.iter()) {
            if !is_valid_env_var_name(var) {
                return Err(format!("非法的 native_dock 环境变量名: {}", var));
            }
        }
        for sp in &self.search_subpaths {
            if !is_safe_relative_subpath(sp) {
                return Err(format!("非法的 native_dock.search_subpaths 路径: {}", sp));
            }
        }
        for sp in &self.cli_subpaths {
            if !is_safe_relative_subpath(sp) {
                return Err(format!("非法的 native_dock.cli_subpaths 路径: {}", sp));
            }
        }
        if let Some(ref parent) = self.cli_versioned_parent {
            if !parent.trim().is_empty() && !is_safe_relative_subpath(parent) {
                return Err(format!(
                    "非法的 native_dock.cli_versioned_parent 路径: {}",
                    parent
                ));
            }
        }
        if let Some(ref ep) = self.exe_path {
            let trimmed = ep.trim();
            if !trimmed.is_empty() && path_has_parent_traversal(Path::new(trimmed)) {
                return Err("native_dock.exe_path 禁止包含路径穿越 '..'".to_string());
            }
        }
        if let Some(ref cp) = self.cli_path {
            let trimmed = cp.trim();
            if !trimmed.is_empty() && path_has_parent_traversal(Path::new(trimmed)) {
                return Err("native_dock.cli_path 禁止包含路径穿越 '..'".to_string());
            }
        }
        if self.launch_args.len() > 16 {
            return Err("native_dock.launch_args 最多允许 16 个参数".to_string());
        }
        for arg in &self.launch_args {
            if arg.trim().is_empty()
                || arg.len() > 256
                || arg.contains('\0')
                || arg.contains('\r')
                || arg.contains('\n')
            {
                return Err("非法的 native_dock.launch_args 参数".to_string());
            }
        }
        Ok(())
    }

    pub fn normalized_exe_names_lower(&self) -> Vec<String> {
        self.exe_names
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect()
    }

    pub fn normalized_window_classes(&self) -> Vec<String> {
        self.window_classes
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    }
}

pub fn resolve_plugin_dock_spec(data_dir: &Path, plugin_id: &str) -> Result<NativeDockSpec, String> {
    let tid = plugin_id.trim();
    if !is_valid_plugin_id(tid) {
        return Err(format!("非法的插件 ID 或保留核心引擎: {}", plugin_id));
    }
    let tools = orlo_core::mcp::load_tools_merged(data_dir);
    let cfg = tools
        .get(tid)
        .and_then(|v| v.as_object())
        .ok_or_else(|| format!("未找到插件: {}", tid))?;
    if !cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Err(format!("插件 '{}' 未启用，无法执行原生窗口贴合", tid));
    }
    let nd_val = cfg
        .get("native_dock")
        .filter(|v| v.is_object())
        .ok_or_else(|| format!("插件 '{}' 未声明有效的 native_dock 配置", tid))?;
    let spec: NativeDockSpec = serde_json::from_value(nd_val.clone())
        .map_err(|e| format!("解析插件 '{}' 的 native_dock 失败: {}", tid, e))?;
    spec.validate()?;
    Ok(spec)
}

pub fn discover_spec_paths_with_roots(
    spec: &NativeDockSpec,
    install_roots: &[PathBuf],
) -> (Option<PathBuf>, Option<PathBuf>) {
    let exe_names_lower = spec.normalized_exe_names_lower();
    let cli_names_lower: Vec<String> = spec
        .cli_exe_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| vec![s.to_ascii_lowercase()])
        .unwrap_or_default();

    let mut exe_path: Option<PathBuf> = None;
    let mut cli_path: Option<PathBuf> = None;

    if let Some(raw) = spec
        .exe_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = PathBuf::from(raw);
        if !path_has_parent_traversal(&p)
            && p.is_file()
            && path_matches_allowed_names(&p, &exe_names_lower)
        {
            exe_path = Some(p);
        }
    }
    if let Some(raw) = spec
        .cli_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = PathBuf::from(raw);
        if !path_has_parent_traversal(&p)
            && p.is_file()
            && path_matches_allowed_names(&p, &cli_names_lower)
        {
            cli_path = Some(p);
        }
    }

    if exe_path.is_none() {
        for var in &spec.env_exe_vars {
            if let Ok(val) = std::env::var(var.trim()) {
                let p = PathBuf::from(val.trim());
                if !path_has_parent_traversal(&p)
                    && p.is_file()
                    && path_matches_allowed_names(&p, &exe_names_lower)
                {
                    exe_path = Some(p);
                    break;
                }
            }
        }
    }
    if cli_path.is_none() {
        for var in &spec.env_cli_vars {
            if let Ok(val) = std::env::var(var.trim()) {
                let p = PathBuf::from(val.trim());
                if !path_has_parent_traversal(&p)
                    && p.is_file()
                    && path_matches_allowed_names(&p, &cli_names_lower)
                {
                    cli_path = Some(p);
                    break;
                }
            }
        }
    }

    for root in install_roots {
        if !root.is_dir() {
            continue;
        }
        if exe_path.is_none() {
            for sp in &spec.search_subpaths {
                let cand = join_validated_subpath(root, sp);
                if cand.is_file() && path_matches_allowed_names(&cand, &exe_names_lower) {
                    exe_path = Some(cand);
                    break;
                }
            }
        }
        if cli_path.is_none() {
            for sp in &spec.cli_subpaths {
                let cand = join_validated_subpath(root, sp);
                if cand.is_file() && path_matches_allowed_names(&cand, &cli_names_lower) {
                    cli_path = Some(cand);
                    break;
                }
            }
        }
        if cli_path.is_none() {
            if let (Some(parent_rel), Some(cli_name)) = (
                spec.cli_versioned_parent
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                spec.cli_exe_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
            ) {
                let parent_dir = join_validated_subpath(root, parent_rel);
                if parent_dir.is_dir() {
                    if let Ok(entries) = std::fs::read_dir(&parent_dir) {
                        let mut versioned: Vec<PathBuf> = entries
                            .flatten()
                            .map(|e| e.path().join(cli_name))
                            .filter(|p| p.is_file())
                            .collect();
                        versioned.sort();
                        if let Some(last) = versioned.pop() {
                            cli_path = Some(last);
                        }
                    }
                }
            }
        }
        if exe_path.is_some() && cli_path.is_some() {
            break;
        }
    }

    (exe_path, cli_path)
}

pub fn discover_spec_paths(spec: &NativeDockSpec) -> (Option<PathBuf>, Option<PathBuf>) {
    let mut roots: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        for var in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Some(v) = std::env::var_os(var) {
                roots.push(PathBuf::from(v));
            }
        }
    }
    discover_spec_paths_with_roots(spec, &roots)
}

#[cfg(target_os = "windows")]
mod win {
    use super::{
        map_logical_rect_to_physical, rank_target_candidates, CandidateSelection, CandidateWindow,
        DockGeometryResult, LogicalRect, NativeDockSpec, ParkedWindow, SavedOwnerRect,
    };
    use std::ffi::c_void;
    use std::path::Path;

    pub type Hwnd = *mut c_void;
    type Handle = *mut c_void;
    type Hmonitor = *mut c_void;

    const GW_OWNER: u32 = 4;
    const GWLP_HWNDPARENT: i32 = -8;
    const SW_HIDE: i32 = 0;
    const SW_SHOWNOACTIVATE: i32 = 4;
    const SW_SHOWMINNOACTIVE: i32 = 7;
    const SW_RESTORE: i32 = 9;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_SHOWWINDOW: u32 = 0x0040;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    const SWP_ASYNCWINDOWPOS: u32 = 0x4000;
    const HWND_TOP: Hwnd = std::ptr::null_mut();
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
    const WM_CLOSE: u32 = 0x0010;
    const WM_GETMINMAXINFO: u32 = 0x0024;
    const SMTO_ABORTIFHUNG: u32 = 0x0002;
    const MONITOR_DEFAULTTONEAREST: u32 = 2;

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub struct Rect {
        pub left: i32,
        pub top: i32,
        pub right: i32,
        pub bottom: i32,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub struct Point {
        pub x: i32,
        pub y: i32,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct MinMaxInfo {
        pt_reserved: Point,
        pt_max_size: Point,
        pt_max_position: Point,
        pt_min_track_size: Point,
        pt_max_track_size: Point,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct MonitorInfo {
        cb_size: u32,
        rc_monitor: Rect,
        rc_work: Rect,
        dw_flags: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            cb: unsafe extern "system" fn(Hwnd, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn IsWindow(hwnd: Hwnd) -> i32;
        fn IsWindowVisible(hwnd: Hwnd) -> i32;
        fn IsWindowEnabled(hwnd: Hwnd) -> i32;
        fn IsIconic(hwnd: Hwnd) -> i32;
        fn IsZoomed(hwnd: Hwnd) -> i32;
        fn GetDpiForWindow(hwnd: Hwnd) -> u32;
        fn GetWindow(hwnd: Hwnd, cmd: u32) -> Hwnd;
        fn GetClassNameW(hwnd: Hwnd, buf: *mut u16, max_count: i32) -> i32;
        fn GetWindowRect(hwnd: Hwnd, rect: *mut Rect) -> i32;
        fn GetClientRect(hwnd: Hwnd, rect: *mut Rect) -> i32;
        fn GetWindowThreadProcessId(hwnd: Hwnd, pid: *mut u32) -> u32;
        fn SetWindowLongPtrW(hwnd: Hwnd, index: i32, new_long: isize) -> isize;
        fn SetWindowPos(
            hwnd: Hwnd,
            insert_after: Hwnd,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn ShowWindowAsync(hwnd: Hwnd, cmd_show: i32) -> i32;
        fn EnableWindow(hwnd: Hwnd, enable: i32) -> i32;
        fn ClientToScreen(hwnd: Hwnd, point: *mut Point) -> i32;
        fn SetForegroundWindow(hwnd: Hwnd) -> i32;
        fn PostMessageW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn SendMessageTimeoutW(
            hwnd: Hwnd,
            msg: u32,
            wparam: usize,
            lparam: isize,
            fu_flags: u32,
            u_timeout: u32,
            lpdw_result: *mut usize,
        ) -> isize;
        fn MonitorFromWindow(hwnd: Hwnd, flags: u32) -> Hmonitor;
        fn GetMonitorInfoW(hmonitor: Hmonitor, lpmi: *mut MonitorInfo) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn QueryFullProcessImageNameW(
            process: Handle,
            flags: u32,
            exe_name: *mut u16,
            size: *mut u32,
        ) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmGetWindowAttribute(
            hwnd: Hwnd,
            attr: u32,
            pv_attr: *mut c_void,
            cb_attr: u32,
        ) -> i32;
    }

    pub fn is_valid_hwnd(hwnd: isize) -> bool {
        if hwnd == 0 {
            return false;
        }
        unsafe { IsWindow(hwnd as Hwnd) != 0 }
    }

    /// Reads the window's DPI scale factor directly via Win32 `GetDpiForWindow` without
    /// posting to Tauri's UI thread event loop.
    pub fn window_scale_factor(hwnd: isize) -> f64 {
        if hwnd == 0 {
            return 1.0;
        }
        let dpi = unsafe { GetDpiForWindow(hwnd as Hwnd) };
        if dpi > 0 {
            (dpi as f64) / 96.0
        } else {
            1.0
        }
    }

    /// Only invokes `EnableWindow` when the target window's enabled state actually differs,
    /// avoiding redundant cross-process synchronous `WM_ENABLE` messages.
    unsafe fn set_window_enabled_if_changed(target: Hwnd, enabled: bool) {
        let cur_enabled = IsWindowEnabled(target) != 0;
        if cur_enabled != enabled {
            EnableWindow(target, if enabled { 1 } else { 0 });
        }
    }

    pub fn owner_is_visible_not_iconic(owner_hwnd: isize) -> bool {
        let owner = owner_hwnd as Hwnd;
        unsafe {
            IsWindow(owner) != 0 && IsIconic(owner) == 0 && IsWindowVisible(owner) != 0
        }
    }

    pub fn owner_client_size(owner_hwnd: isize) -> (i32, i32) {
        let mut rc = Rect::default();
        unsafe {
            if GetClientRect(owner_hwnd as Hwnd, &mut rc) != 0 {
                return ((rc.right - rc.left).max(0), (rc.bottom - rc.top).max(0));
            }
        }
        (0, 0)
    }

    fn process_image_name(pid: u32) -> Option<String> {
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return None;
            }
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len);
            CloseHandle(h);
            if ok == 0 || len == 0 {
                return None;
            }
            Some(String::from_utf16_lossy(&buf[..len as usize]))
        }
    }

    fn window_class_name(hwnd: Hwnd) -> String {
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn dwm_extended_frame_bounds(hwnd: Hwnd) -> Option<Rect> {
        let mut ext_rect = Rect::default();
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut ext_rect as *mut Rect) as *mut c_void,
                std::mem::size_of::<Rect>() as u32,
            )
        };
        if hr == 0 && ext_rect.right > ext_rect.left && ext_rect.bottom > ext_rect.top {
            Some(ext_rect)
        } else {
            None
        }
    }

    fn dwm_border_insets(hwnd: Hwnd) -> (i32, i32, i32, i32) {
        let mut win_rect = Rect::default();
        unsafe {
            if GetWindowRect(hwnd, &mut win_rect) == 0 {
                return (0, 0, 0, 0);
            }
        }
        let Some(ext_rect) = dwm_extended_frame_bounds(hwnd) else {
            return (0, 0, 0, 0);
        };
        let clamp = |v: i32| v.clamp(0, 18);
        (
            clamp(ext_rect.left - win_rect.left),
            clamp(ext_rect.top - win_rect.top),
            clamp(win_rect.right - ext_rect.right),
            clamp(win_rect.bottom - ext_rect.bottom),
        )
    }

    pub fn query_min_track_size(hwnd: Hwnd) -> Option<(i32, i32)> {
        let mut mmi = MinMaxInfo::default();
        let mut result: usize = 0;
        let ok = unsafe {
            SendMessageTimeoutW(
                hwnd,
                WM_GETMINMAXINFO,
                0,
                (&mut mmi as *mut MinMaxInfo) as isize,
                SMTO_ABORTIFHUNG,
                150,
                &mut result,
            )
        };
        if ok == 0 {
            return None;
        }
        let w = mmi.pt_min_track_size.x.max(0);
        let h = mmi.pt_min_track_size.y.max(0);
        if w == 0 && h == 0 {
            return None;
        }
        Some((w, h))
    }

    fn query_visible_min_size(hwnd: Hwnd) -> (i32, i32) {
        let Some((raw_w, raw_h)) = query_min_track_size(hwnd) else {
            return (0, 0);
        };
        let (pad_l, pad_t, pad_r, pad_b) = if unsafe { IsIconic(hwnd) != 0 } {
            (0, 0, 0, 0)
        } else {
            dwm_border_insets(hwnd)
        };
        (
            (raw_w - pad_l - pad_r).max(0),
            (raw_h - pad_t - pad_b).max(0),
        )
    }

    struct SearchCtx<'a> {
        owner_hwnd: Hwnd,
        preferred_hwnd: Option<isize>,
        exe_names_lower: &'a [String],
        window_classes: &'a [String],
        candidates: Vec<CandidateWindow>,
    }

    unsafe extern "system" fn enum_target_cb(hwnd: Hwnd, lparam: isize) -> i32 {
        let ctx = &mut *(lparam as *mut SearchCtx);
        let is_preferred = ctx.preferred_hwnd == Some(hwnd as isize);
        let iconic = IsIconic(hwnd) != 0;
        if !is_preferred && !iconic && IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let owner = GetWindow(hwnd, GW_OWNER);
        if !owner.is_null() && owner != ctx.owner_hwnd {
            return 1;
        }
        if !ctx.window_classes.is_empty() {
            let cls = window_class_name(hwnd);
            if !ctx.window_classes.iter().any(|allowed| allowed == &cls) {
                return 1;
            }
        }
        if !iconic && !is_preferred {
            let mut rect = Rect::default();
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return 1;
            }
            if (rect.right - rect.left) < 160 || (rect.bottom - rect.top) < 120 {
                return 1;
            }
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return 1;
        }
        if let Some(img) = process_image_name(pid) {
            if let Some(fname) = Path::new(&img).file_name().and_then(|s| s.to_str()) {
                let low = fname.to_ascii_lowercase();
                if ctx.exe_names_lower.iter().any(|allowed| allowed == &low) {
                    let (min_vis_w, min_vis_h) = query_visible_min_size(hwnd);
                    ctx.candidates.push(CandidateWindow {
                        hwnd: hwnd as isize,
                        iconic,
                        min_vis_w,
                        min_vis_h,
                    });
                }
            }
        }
        1
    }

    pub fn enumerate_target_candidates(
        owner_hwnd: isize,
        spec: &NativeDockSpec,
        preferred_hwnd: Option<isize>,
    ) -> Vec<CandidateWindow> {
        let exe_names_lower = spec.normalized_exe_names_lower();
        if exe_names_lower.is_empty() {
            return Vec::new();
        }
        let window_classes = spec.normalized_window_classes();
        let mut ctx = SearchCtx {
            owner_hwnd: owner_hwnd as Hwnd,
            preferred_hwnd,
            exe_names_lower: &exe_names_lower,
            window_classes: &window_classes,
            candidates: Vec::new(),
        };
        unsafe {
            EnumWindows(enum_target_cb, (&mut ctx as *mut SearchCtx) as isize);
        }
        ctx.candidates
    }

    pub fn find_best_target_hwnd(
        owner_hwnd: isize,
        spec: &NativeDockSpec,
        desired_pw: i32,
        desired_ph: i32,
        preferred_hwnd: Option<isize>,
    ) -> CandidateSelection {
        let cands = enumerate_target_candidates(owner_hwnd, spec, preferred_hwnd);
        rank_target_candidates(&cands, desired_pw, desired_ph, preferred_hwnd)
    }

    pub fn spawn_target_detached(exe_path: &Path, launch_args: &[String]) -> Result<(), String> {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        // Break away from the desktop Job Object when permitted so closing ADE never kills
        // the user's standalone external app; fall back cleanly if breakaway is disallowed.
        let breakaway_flags: u32 = 0x0100_0000 | 0x0000_0008 | 0x0000_0200;
        let normal_flags: u32 = 0x0000_0008 | 0x0000_0200;

        let try_spawn = |flags: u32| {
            Command::new(exe_path)
                .args(launch_args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(flags)
                .spawn()
        };

        let label = exe_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("target executable");
        try_spawn(breakaway_flags)
            .or_else(|_| try_spawn(normal_flags))
            .map(|_| ())
            .map_err(|e| format!("拉起 {} 失败: {}", label, e))
    }

    pub fn monitor_work_area(owner: Hwnd) -> Option<Rect> {
        let hmon = unsafe { MonitorFromWindow(owner, MONITOR_DEFAULTTONEAREST) };
        if hmon.is_null() {
            return None;
        }
        let mut info = MonitorInfo {
            cb_size: std::mem::size_of::<MonitorInfo>() as u32,
            ..Default::default()
        };
        let ok = unsafe { GetMonitorInfoW(hmon, &mut info) };
        if ok != 0 && info.rc_work.right > info.rc_work.left && info.rc_work.bottom > info.rc_work.top
        {
            Some(info.rc_work)
        } else {
            None
        }
    }

    pub fn owner_normal_rect_and_work_area(owner_hwnd: isize) -> Option<(Rect, Rect)> {
        let owner = owner_hwnd as Hwnd;
        unsafe {
            if IsWindow(owner) == 0
                || IsZoomed(owner) != 0
                || IsIconic(owner) != 0
                || IsWindowVisible(owner) == 0
            {
                return None;
            }
            let mut cur_rc = Rect::default();
            if GetWindowRect(owner, &mut cur_rc) == 0 {
                return None;
            }
            let work = monitor_work_area(owner)?;
            Some((cur_rc, work))
        }
    }

    pub fn set_owner_rect(
        owner_hwnd: isize,
        left: i32,
        top: i32,
        width: i32,
        height: i32,
    ) -> bool {
        let owner = owner_hwnd as Hwnd;
        unsafe {
            if IsWindow(owner) == 0 {
                return false;
            }
            SetWindowPos(
                owner,
                std::ptr::null_mut(),
                left,
                top,
                width,
                height,
                SWP_NOZORDER | SWP_NOACTIVATE,
            ) != 0
        }
    }

    pub fn restore_owner_rect_if_normal(owner_hwnd: isize, orig: SavedOwnerRect) {
        let owner = owner_hwnd as Hwnd;
        unsafe {
            if IsWindow(owner) == 0 || IsZoomed(owner) != 0 || IsIconic(owner) != 0 {
                return;
            }
            let w = (orig.right - orig.left).max(320);
            let h = (orig.bottom - orig.top).max(240);
            SetWindowPos(
                owner,
                std::ptr::null_mut(),
                orig.left,
                orig.top,
                w,
                h,
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
            );
        }
    }

    pub fn apply_docked_geometry(
        owner_hwnd: isize,
        target_hwnd: isize,
        rect: LogicalRect,
        scale: f64,
        visible: bool,
        locked: bool,
        frame_changed: bool,
    ) -> Option<DockGeometryResult> {
        let target = target_hwnd as Hwnd;
        let owner = owner_hwnd as Hwnd;
        unsafe {
            if IsWindow(target) == 0 || IsWindow(owner) == 0 {
                return None;
            }
            if frame_changed || GetWindow(target, GW_OWNER) != owner {
                SetWindowLongPtrW(target, GWLP_HWNDPARENT, owner_hwnd);
            }

            if !visible
                || rect.width < 80.0
                || rect.height < 80.0
                || IsIconic(owner) != 0
                || IsWindowVisible(owner) == 0
            {
                ShowWindowAsync(target, SW_HIDE);
                return None;
            }

            let mut restored = false;
            if IsIconic(target) != 0 || IsZoomed(target) != 0 {
                ShowWindowAsync(target, SW_RESTORE);
                restored = true;
            }

            let mut origin = Point::default();
            if ClientToScreen(owner, &mut origin) == 0 {
                return None;
            }
            let (client_w, client_h) = owner_client_size(owner_hwnd);
            let (px, py, pw, ph, sx, sy) = map_logical_rect_to_physical(
                rect, origin.x, origin.y, client_w, client_h, scale,
            );

            let (min_vis_w, min_vis_h) = query_visible_min_size(target);
            let min_width_logical = if min_vis_w > 0 {
                Some(((min_vis_w as f64) / sx).ceil() as i32)
            } else {
                None
            };
            let min_height_logical = if min_vis_h > 0 {
                Some(((min_vis_h as f64) / sy).ceil() as i32)
            } else {
                None
            };

            let (target_x, target_y, target_w, target_h, dock_mode, clamped) =
                if min_vis_w <= pw + 16 {
                    let clamped_h = min_vis_h > ph + 16;
                    (px, py, pw, ph.max(min_vis_h), "inside".to_string(), clamped_h)
                } else {
                    let mut owner_win_rc = Rect::default();
                    let _ = GetWindowRect(owner, &mut owner_win_rc);
                    let owner_ext = dwm_extended_frame_bounds(owner).unwrap_or(owner_win_rc);
                    let work = monitor_work_area(owner).unwrap_or(Rect {
                        left: owner_ext.left,
                        top: owner_ext.top,
                        right: owner_ext.right + min_vis_w.max(pw),
                        bottom: owner_ext.bottom,
                    });
                    let want_w = min_vis_w.max(pw);
                    let want_h = (owner_ext.bottom - owner_ext.top)
                        .max(min_vis_h)
                        .min((work.bottom - work.top).max(120))
                        .max(120);
                    let snap_y = owner_ext
                        .top
                        .clamp(work.top, (work.bottom - want_h).max(work.top));

                    if owner_ext.right + want_w <= work.right + 16 {
                        let snap_x = owner_ext
                            .right
                            .min((work.right - want_w).max(work.left))
                            .max(work.left);
                        (
                            snap_x,
                            snap_y,
                            want_w,
                            want_h,
                            "side_snap".to_string(),
                            true,
                        )
                    } else if owner_ext.left - want_w >= work.left - 16 {
                        (
                            (owner_ext.left - want_w).max(work.left),
                            snap_y,
                            want_w,
                            want_h,
                            "side_snap".to_string(),
                            true,
                        )
                    } else {
                        let clamped_x = px.min((work.right - want_w).max(work.left)).max(work.left);
                        let clamped_h = ph.max(min_vis_h).min((work.bottom - work.top).max(120));
                        let clamped_y = py.min((work.bottom - clamped_h).max(work.top)).max(work.top);
                        (
                            clamped_x,
                            clamped_y,
                            want_w,
                            clamped_h,
                            "inside".to_string(),
                            true,
                        )
                    }
                };

            let (pad_l, pad_t, pad_r, pad_b) = dwm_border_insets(target);
            // Always pass SWP_ASYNCWINDOWPOS for cross-process targets so a busy external
            // browser (e.g. ego.exe) can never stall or deadlock the Studio host thread.
            let mut flags = SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS;
            if frame_changed || restored {
                flags |= SWP_FRAMECHANGED;
            }
            SetWindowPos(
                target,
                HWND_TOP,
                target_x - pad_l,
                target_y - pad_t,
                target_w + pad_l + pad_r,
                target_h + pad_t + pad_b,
                flags,
            );

            ShowWindowAsync(target, SW_SHOWNOACTIVATE);
            set_window_enabled_if_changed(target, !locked);

            Some(DockGeometryResult {
                dock_mode,
                clamped,
                min_width: min_width_logical,
                min_height: min_height_logical,
            })
        }
    }

    pub fn set_locked(target_hwnd: isize, locked: bool) {
        let target = target_hwnd as Hwnd;
        unsafe {
            if IsWindow(target) != 0 {
                set_window_enabled_if_changed(target, !locked);
            }
        }
    }

    pub fn hide_window(target_hwnd: isize) {
        let target = target_hwnd as Hwnd;
        unsafe {
            if IsWindow(target) != 0 {
                // Non-blocking: may be called from the UI thread (minimize / close).
                ShowWindowAsync(target, SW_HIDE);
            }
        }
    }

    pub fn park_hidden_window(target_hwnd: isize) {
        let target = target_hwnd as Hwnd;
        unsafe {
            if IsWindow(target) == 0 {
                return;
            }
            // Hide asynchronously first so the window vanishes immediately even before
            // detaching ownership, then clear owner/lock only when actually set.
            ShowWindowAsync(target, SW_HIDE);
            set_window_enabled_if_changed(target, true);
            if !GetWindow(target, GW_OWNER).is_null() {
                SetWindowLongPtrW(target, GWLP_HWNDPARENT, 0);
            }
        }
    }

    pub fn release_parked_on_exit(parked: ParkedWindow) {
        let target = parked.hwnd as Hwnd;
        unsafe {
            if IsWindow(target) == 0 {
                return;
            }
            set_window_enabled_if_changed(target, true);
            if !GetWindow(target, GW_OWNER).is_null() {
                SetWindowLongPtrW(target, GWLP_HWNDPARENT, 0);
            }
            if parked.launched_by_us {
                PostMessageW(target, WM_CLOSE, 0, 0);
            } else {
                ShowWindowAsync(target, SW_SHOWMINNOACTIVE);
            }
        }
    }

    pub fn detach_window(target_hwnd: isize, restore_focus: bool) {
        let target = target_hwnd as Hwnd;
        unsafe {
            if IsWindow(target) == 0 {
                return;
            }
            set_window_enabled_if_changed(target, true);
            if !GetWindow(target, GW_OWNER).is_null() {
                SetWindowLongPtrW(target, GWLP_HWNDPARENT, 0);
            }
            if IsIconic(target) != 0 {
                ShowWindowAsync(
                    target,
                    if restore_focus {
                        SW_RESTORE
                    } else {
                        SW_SHOWNOACTIVATE
                    },
                );
            } else {
                ShowWindowAsync(target, SW_SHOWNOACTIVATE);
            }
            if restore_focus {
                SetForegroundWindow(target);
            }
        }
    }
}

pub(crate) fn main_owner_hwnd_and_scale(app: &AppHandle) -> Option<(isize, f64)> {
    #[cfg(target_os = "windows")]
    {
        let cached = MAIN_OWNER_HWND.load(Ordering::Acquire);
        if cached != 0 && win::is_valid_hwnd(cached) {
            return Some((cached, win::window_scale_factor(cached)));
        }
        let win = app.get_window("main")?;
        let hwnd = win.hwnd().ok()?.0 as isize;
        MAIN_OWNER_HWND.store(hwnd, Ordering::Release);
        Some((hwnd, win::window_scale_factor(hwnd)))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        None
    }
}

pub(crate) fn main_owner_client_metrics(app: &AppHandle) -> Option<(i32, i32, f64, bool)> {
    #[cfg(target_os = "windows")]
    {
        let (owner_hwnd, scale) = main_owner_hwnd_and_scale(app)?;
        let (cw, ch) = win::owner_client_size(owner_hwnd);
        let vis = win::owner_is_visible_not_iconic(owner_hwnd);
        Some((cw, ch, scale, vis))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        None
    }
}

fn build_status_for_spec(
    app: &AppHandle,
    plugin_id: &str,
    spec: &NativeDockSpec,
) -> NativeWindowDockStatus {
    let (exe_path, cli_path) = discover_spec_paths(spec);
    let exe_found = exe_path.is_some();
    let cli_found = cli_path.is_some();

    #[cfg(target_os = "windows")]
    {
        let owner = main_owner_hwnd_and_scale(app).map(|(h, _)| h).unwrap_or(0);
        let state = app.try_state::<NativeDockState>();
        let (
            is_active,
            stored_hwnd,
            parked_hwnd,
            visible,
            locked,
            dock_mode,
            clamped,
            min_width,
            min_height,
        ) = state
            .map(|s| {
                let mut g = s.lock();
                g.parked_hwnds.retain(|_, p| win::is_valid_hwnd(p.hwnd));
                let same = g.active_plugin_id.as_deref() == Some(plugin_id);
                let parked = g.parked_hwnds.get(plugin_id).map(|p| p.hwnd);
                (
                    same,
                    g.hwnd,
                    parked,
                    g.visible,
                    g.locked,
                    g.dock_mode.clone(),
                    g.clamped,
                    g.min_width,
                    g.min_height,
                )
            })
            .unwrap_or((
                false,
                None,
                None,
                false,
                false,
                "inside".to_string(),
                false,
                None,
                None,
            ));

        let valid_docked = if is_active {
            stored_hwnd.filter(|h| win::is_valid_hwnd(*h))
        } else {
            None
        };
        let running_hwnd = valid_docked.or(parked_hwnd).or_else(|| {
            let sel = win::find_best_target_hwnd(owner, spec, 640, 480, None);
            sel.best_fitting.or(sel.best_oversized)
        });

        NativeWindowDockStatus {
            plugin_id: plugin_id.to_string(),
            supported: true,
            installed: exe_found,
            exe_found,
            cli_found,
            running: running_hwnd.is_some(),
            docked: valid_docked.is_some(),
            visible: valid_docked.is_some() && visible,
            locked: valid_docked.is_some() && locked,
            hwnd: running_hwnd,
            dock_mode: if valid_docked.is_some() {
                dock_mode
            } else {
                "inside".to_string()
            },
            clamped: valid_docked.is_some() && clamped,
            min_width: if valid_docked.is_some() {
                min_width
            } else {
                None
            },
            min_height: if valid_docked.is_some() {
                min_height
            } else {
                None
            },
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        NativeWindowDockStatus {
            plugin_id: plugin_id.to_string(),
            supported: false,
            installed: exe_found,
            exe_found,
            cli_found,
            running: false,
            docked: false,
            visible: false,
            locked: false,
            hwnd: None,
            dock_mode: "inside".to_string(),
            clamped: false,
            min_width: None,
            min_height: None,
        }
    }
}

pub fn probe_status(
    app: &AppHandle,
    data_dir: &Path,
    plugin_id: &str,
) -> Result<NativeWindowDockStatus, String> {
    let tid = plugin_id.trim();
    let spec = resolve_plugin_dock_spec(data_dir, tid)?;
    Ok(build_status_for_spec(app, tid, &spec))
}

#[cfg(target_os = "windows")]
fn resync_if_still_active(app: &AppHandle, expected_pid: &str, expected_hwnd: isize) {
    let (Some((owner_hwnd, scale)), Some(state)) = (
        main_owner_hwnd_and_scale(app),
        app.try_state::<NativeDockState>(),
    ) else {
        return;
    };
    // Snapshot under the lock, then release it BEFORE touching the foreign window.
    let (rect, locked) = {
        let mut guard = state.lock();
        if guard.active_plugin_id.as_deref() != Some(expected_pid)
            || guard.hwnd != Some(expected_hwnd)
            || !guard.visible
        {
            return;
        }
        if !win::is_valid_hwnd(expected_hwnd) {
            guard.clear_invalid_active();
            guard.fresh_spawn_attempted_for = None;
            return;
        }
        match guard.rect {
            Some(r) => (r, guard.locked),
            None => return,
        }
    };
    if let Some(geom) =
        win::apply_docked_geometry(owner_hwnd, expected_hwnd, rect, scale, true, locked, false)
    {
        let mut guard = state.lock();
        if guard.hwnd == Some(expected_hwnd) {
            guard.apply_geom(geom);
        }
    }
}

pub async fn attach_and_dock(
    app: AppHandle,
    data_dir: PathBuf,
    plugin_id: String,
    rect: LogicalRect,
    launch_if_needed: bool,
    locked: bool,
) -> Result<NativeWindowDockStatus, String> {
    let tid = plugin_id.trim().to_string();
    let spec = resolve_plugin_dock_spec(&data_dir, &tid)?;

    #[cfg(target_os = "windows")]
    {
        let (owner_hwnd, scale) = main_owner_hwnd_and_scale(&app)
            .ok_or_else(|| "无法获取主窗口句柄".to_string())?;
        let (exe_path, _) = discover_spec_paths(&spec);
        let start_epoch = app
            .try_state::<NativeDockState>()
            .map(|s| s.lock().attach_epoch)
            .unwrap_or(0);

        // If another plugin is currently docked, park it hidden & restore host bounds before switching;
        // also check for a valid parked window for `tid` so reopen is <10ms instant.
        let (
            existing_same,
            existing_launched_by_us,
            already_tried_fresh_spawn,
            parked_reuse,
            prev_hwnd_to_park,
            prev_owner_rect,
        ) = if let Some(state) = app.try_state::<NativeDockState>() {
            let mut guard = state.lock();
            let (prev_h, prev_rect) =
                if guard.active_plugin_id.as_deref() != Some(tid.as_str()) {
                    let (_, h, rect) = guard.park_active_window(None);
                    (h, rect)
                } else {
                    (None, None)
                };
            let parked = guard
                .take_parked_for_reattach(&tid)
                .filter(|p| win::is_valid_hwnd(p.hwnd));
            let same = guard.hwnd.filter(|h| {
                guard.active_plugin_id.as_deref() == Some(tid.as_str()) && win::is_valid_hwnd(*h)
            });
            let same_launched = if same.is_some() {
                guard.launched_by_us
            } else {
                false
            };
            let tried = guard.fresh_spawn_attempted_for.as_deref() == Some(tid.as_str());
            (same, same_launched, tried, parked, prev_h, prev_rect)
        } else {
            (None, false, false, None, None, None)
        };

        if prev_hwnd_to_park.is_some() || prev_owner_rect.is_some() {
            let _ = run_serialized(move || {
                if let Some(prev_hwnd) = prev_hwnd_to_park {
                    if win::is_valid_hwnd(prev_hwnd) {
                        win::park_hidden_window(prev_hwnd);
                    }
                }
                if let Some(orig) = prev_owner_rect {
                    win::restore_owner_rect_if_normal(owner_hwnd, orig);
                }
            })
            .await;
        }

        let is_cancelled = |app: &AppHandle| -> bool {
            app.try_state::<NativeDockState>()
                .map(|s| s.lock().attach_epoch != start_epoch)
                .unwrap_or(false)
        };

        let mut spawned_fresh = false;
        let (target_hwnd, final_launched_by_us) = if let Some(parked) = parked_reuse {
            (parked.hwnd, parked.launched_by_us)
        } else {
            let (client_w, client_h) = win::owner_client_size(owner_hwnd);
            let (_, _, desired_pw, desired_ph, _, _) =
                map_logical_rect_to_physical(rect, 0, 0, client_w, client_h, scale);

            // EnumWindows + SendMessageTimeoutW(WM_GETMINMAXINFO) runs on the blocking pool
            // so tokio async workers are never stalled by slow external windows.
            let spec_for_find = spec.clone();
            let sel = tokio::task::spawn_blocking(move || {
                win::find_best_target_hwnd(
                    owner_hwnd,
                    &spec_for_find,
                    desired_pw,
                    desired_ph,
                    existing_same,
                )
            })
            .await
            .map_err(|e| format!("枚举目标窗口线程异常: {}", e))?;

            if is_cancelled(&app) {
                return Err("cancelled: 已切换引擎或关闭分栏，已取消原生窗口贴合".to_string());
            }

            let should_spawn_fresh = launch_if_needed
                && exe_path.is_some()
                && (sel.best_oversized.is_none()
                    || (!spec.launch_args.is_empty() && !already_tried_fresh_spawn));

            let chosen = if let Some(h) = sel.best_fitting {
                h
            } else if should_spawn_fresh {
                spawned_fresh = true;
                let exe = exe_path.as_ref().expect("checked is_some");
                win::spawn_target_detached(exe, &spec.launch_args)?;

                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(6);
                let mut new_fitting: Option<isize> = None;
                let mut new_any: Option<isize> = None;
                let mut first_new_seen_at: Option<std::time::Instant> = None;
                while std::time::Instant::now() < deadline {
                    if is_cancelled(&app) {
                        return Err(
                            "cancelled: 已切换引擎或关闭分栏，已取消原生窗口贴合".to_string()
                        );
                    }
                    let spec_poll = spec.clone();
                    let cands = tokio::task::spawn_blocking(move || {
                        win::enumerate_target_candidates(owner_hwnd, &spec_poll, None)
                    })
                    .await
                    .unwrap_or_default();
                    let new_visible: Vec<CandidateWindow> = cands
                        .into_iter()
                        .filter(|c| !c.iconic && !sel.all_existing_hwnds.contains(&c.hwnd))
                        .collect();
                    if !new_visible.is_empty() {
                        let ranked =
                            rank_target_candidates(&new_visible, desired_pw, desired_ph, None);
                        if let Some(fit) = ranked.best_fitting {
                            new_fitting = Some(fit);
                            break;
                        }
                        if new_any.is_none() {
                            new_any = ranked.best_oversized;
                            first_new_seen_at = Some(std::time::Instant::now());
                        } else if let Some(t0) = first_new_seen_at {
                            if t0.elapsed() >= std::time::Duration::from_millis(500) {
                                break;
                            }
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                }
                new_fitting
                    .or(new_any)
                    .or(sel.best_oversized)
                    .ok_or_else(|| {
                        format!(
                            "已拉起插件 '{}' 的目标应用，但暂未检测到可贴合窗口，请稍候重试",
                            tid
                        )
                    })?
            } else if let Some(h) = sel.best_oversized {
                h
            } else if !launch_if_needed {
                return Err(format!(
                    "插件 '{}' 目标应用尚未启动，请开启自动启动或先手动打开应用",
                    tid
                ));
            } else {
                return Err(format!(
                    "未检测到插件 '{}' 声明的可执行程序，请先完成安装或在本地配置中指定路径",
                    tid
                ));
            };

            let launched_flag =
                spawned_fresh || (existing_same == Some(chosen) && existing_launched_by_us);
            (chosen, launched_flag)
        };

        // Serialize the final dock step on the blocking pool, and bail out if the user switched
        // engines / closed the pane while we were waiting for the target window to appear.
        let app_dock = app.clone();
        let tid_dock = tid.clone();
        let spec_dock = spec.clone();
        let status = run_serialized(move || -> Result<NativeWindowDockStatus, String> {
            let cancelled = app_dock
                .try_state::<NativeDockState>()
                .map(|s| s.lock().attach_epoch != start_epoch)
                .unwrap_or(false);
            if cancelled {
                if win::is_valid_hwnd(target_hwnd) {
                    win::park_hidden_window(target_hwnd);
                    if let Some(state) = app_dock.try_state::<NativeDockState>() {
                        let mut guard = state.lock();
                        if guard.hwnd != Some(target_hwnd) {
                            guard.parked_hwnds.insert(
                                tid_dock.clone(),
                                ParkedWindow {
                                    hwnd: target_hwnd,
                                    launched_by_us: final_launched_by_us,
                                },
                            );
                        }
                    }
                }
                return Err("cancelled: 已切换引擎或关闭分栏，已取消原生窗口贴合".to_string());
            }

            let geom = win::apply_docked_geometry(
                owner_hwnd,
                target_hwnd,
                rect,
                scale,
                true,
                locked,
                true,
            );

            if let Some(state) = app_dock.try_state::<NativeDockState>() {
                let mut guard = state.lock();
                guard.parked_hwnds.remove(&tid_dock);
                guard.active_plugin_id = Some(tid_dock.clone());
                guard.hwnd = Some(target_hwnd);
                guard.launched_by_us = final_launched_by_us;
                guard.rect = Some(rect);
                guard.visible = true;
                guard.locked = locked;
                if spawned_fresh {
                    guard.fresh_spawn_attempted_for = Some(tid_dock.clone());
                }
                if let Some(g) = geom {
                    guard.apply_geom(g);
                } else {
                    guard.dock_mode = "inside".to_string();
                    guard.clamped = false;
                    guard.min_width = None;
                    guard.min_height = None;
                }
            }

            Ok(build_status_for_spec(&app_dock, &tid_dock, &spec_dock))
        })
        .await??;

        // Post-attach settle resync at 220ms and 550ms to defeat Chromium startup WINDOWPLACEMENT overwrite
        let app_clone = app.clone();
        let expected_pid = tid.clone();
        let expected_hwnd = target_hwnd;
        tokio::spawn(async move {
            for delay_ms in [220u64, 330u64] {
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                let app_inner = app_clone.clone();
                let pid_inner = expected_pid.clone();
                let _ = run_serialized(move || {
                    resync_if_still_active(&app_inner, &pid_inner, expected_hwnd)
                })
                .await;
            }
        });

        Ok(status)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, rect, launch_if_needed, locked, spec);
        Err("当前平台暂不支持原生窗口贴合".to_string())
    }
}

pub fn sync_bounds(
    app: &AppHandle,
    data_dir: &Path,
    plugin_id: &str,
    rect: Option<LogicalRect>,
    visible: bool,
) -> Result<NativeWindowDockStatus, String> {
    let tid = plugin_id.trim();
    let spec = resolve_plugin_dock_spec(data_dir, tid)?;

    #[cfg(target_os = "windows")]
    {
        if let (Some((owner_hwnd, scale)), Some(state)) = (
            main_owner_hwnd_and_scale(app),
            app.try_state::<NativeDockState>(),
        ) {
            // Snapshot + mutate under the lock; apply Win32 geometry after releasing it.
            let target = {
                let mut guard = state.lock();
                if guard.active_plugin_id.as_deref() != Some(tid) {
                    None
                } else {
                    if let Some(r) = rect {
                        guard.rect = Some(r);
                    }
                    guard.visible = visible;
                    match guard.hwnd {
                        Some(hwnd) if win::is_valid_hwnd(hwnd) => {
                            guard.rect.map(|r| (hwnd, r, guard.visible, guard.locked))
                        }
                        Some(_) => {
                            guard.clear_invalid_active();
                            None
                        }
                        None => None,
                    }
                }
            };
            if let Some((hwnd, r, vis, locked)) = target {
                if let Some(geom) =
                    win::apply_docked_geometry(owner_hwnd, hwnd, r, scale, vis, locked, false)
                {
                    let mut guard = state.lock();
                    if guard.hwnd == Some(hwnd) {
                        guard.apply_geom(geom);
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (rect, visible);
    }
    Ok(build_status_for_spec(app, tid, &spec))
}

/// UI-thread-safe resync: schedules [`resync_current_bounds`] on the serialized blocking pool.
pub fn resync_current_bounds_async(app: &AppHandle) {
    let has_active_dock = app
        .try_state::<NativeDockState>()
        .and_then(|s| s.inner.try_lock().ok().map(|g| g.hwnd.is_some()))
        .unwrap_or(true);
    if !has_active_dock {
        return;
    }
    let app = app.clone();
    spawn_serialized(move || resync_current_bounds(&app));
}

pub fn resync_current_bounds(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        if let (Some((owner_hwnd, scale)), Some(state)) = (
            main_owner_hwnd_and_scale(app),
            app.try_state::<NativeDockState>(),
        ) {
            let target = {
                let mut guard = state.lock();
                match guard.hwnd {
                    Some(hwnd) if win::is_valid_hwnd(hwnd) => {
                        guard.rect.map(|r| (hwnd, r, guard.visible, guard.locked))
                    }
                    Some(_) => {
                        guard.clear_invalid_active();
                        None
                    }
                    None => None,
                }
            };
            if let Some((hwnd, r, vis, locked)) = target {
                if let Some(geom) =
                    win::apply_docked_geometry(owner_hwnd, hwnd, r, scale, vis, locked, false)
                {
                    let mut guard = state.lock();
                    if guard.hwnd == Some(hwnd) {
                        guard.apply_geom(geom);
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

pub fn set_locked(
    app: &AppHandle,
    data_dir: &Path,
    plugin_id: &str,
    locked: bool,
) -> Result<NativeWindowDockStatus, String> {
    let tid = plugin_id.trim();
    let spec = resolve_plugin_dock_spec(data_dir, tid)?;

    #[cfg(target_os = "windows")]
    {
        if let Some(state) = app.try_state::<NativeDockState>() {
            let target = {
                let mut guard = state.lock();
                if guard.active_plugin_id.as_deref() != Some(tid) {
                    None
                } else {
                    guard.locked = locked;
                    match guard.hwnd {
                        Some(hwnd) if win::is_valid_hwnd(hwnd) => Some(hwnd),
                        Some(_) => {
                            guard.clear_invalid_active();
                            None
                        }
                        None => None,
                    }
                }
            };
            if let Some(hwnd) = target {
                win::set_locked(hwnd, locked);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = locked;
    }
    Ok(build_status_for_spec(app, tid, &spec))
}

pub fn ensure_host_fit(
    app: &AppHandle,
    data_dir: &Path,
    plugin_id: &str,
    extra_width_logical: f64,
    viewport_width: Option<f64>,
) -> Result<NativeHostFitResult, String> {
    let tid = plugin_id.trim();
    let _spec = resolve_plugin_dock_spec(data_dir, tid)?;

    if !extra_width_logical.is_finite() {
        return Ok(NativeHostFitResult {
            expanded: false,
            added_width_logical: 0,
            work_area_capped: false,
        });
    }
    let extra_logical = extra_width_logical.clamp(0.0, 1600.0);
    if extra_logical <= 1.0 {
        return Ok(NativeHostFitResult {
            expanded: false,
            added_width_logical: 0,
            work_area_capped: false,
        });
    }

    #[cfg(target_os = "windows")]
    {
        let state = app
            .try_state::<NativeDockState>()
            .ok_or_else(|| "原生贴合状态未初始化".to_string())?;
        let is_active_docked = state
            .inner
            .lock()
            .map(|g| {
                g.active_plugin_id.as_deref() == Some(tid)
                    && g.hwnd.filter(|h| win::is_valid_hwnd(*h)).is_some()
            })
            .unwrap_or(false);
        if !is_active_docked {
            return Err(format!("插件 '{}' 当前未处于贴合激活状态，无法自动扩展宿主窗口", tid));
        }

        let Some((owner_hwnd, scale)) = main_owner_hwnd_and_scale(app) else {
            return Err("无法获取主窗口句柄".to_string());
        };
        let Some((cur_rc, work)) = win::owner_normal_rect_and_work_area(owner_hwnd) else {
            return Ok(NativeHostFitResult {
                expanded: false,
                added_width_logical: 0,
                work_area_capped: true,
            });
        };

        let (client_w, client_h) = win::owner_client_size(owner_hwnd);
        let (sx, _) = compute_viewport_scales(
            LogicalRect {
                viewport_width,
                ..Default::default()
            },
            client_w,
            client_h,
            scale,
        );
        let extra_px = (extra_logical * sx).ceil() as i32;
        let (new_left, target_w, added_px, work_area_capped) = compute_host_expansion_rect(
            cur_rc.left,
            cur_rc.top,
            cur_rc.right,
            cur_rc.bottom,
            extra_px,
            work.left,
            work.right,
        );

        let mut expanded = false;
        if added_px > 0 {
            let mut saved_freshly = false;
            {
                let mut guard = state.lock();
                if guard.active_plugin_id.as_deref() != Some(tid) {
                    return Err(format!("插件 '{}' 当前未处于贴合激活状态，无法自动扩展宿主窗口", tid));
                }
                if guard.saved_owner_rect.is_none() {
                    guard.saved_owner_rect = Some(SavedOwnerRect {
                        left: cur_rc.left,
                        top: cur_rc.top,
                        right: cur_rc.right,
                        bottom: cur_rc.bottom,
                    });
                    guard.saved_owner_plugin_id = Some(tid.to_string());
                    saved_freshly = true;
                }
            }
            // Release mutex before SetWindowPos on owner to prevent WM_SIZE re-entrancy deadlock
            if win::set_owner_rect(
                owner_hwnd,
                new_left,
                cur_rc.top,
                target_w,
                cur_rc.bottom - cur_rc.top,
            ) {
                expanded = true;
            } else if saved_freshly {
                let mut guard = state.lock();
                guard.saved_owner_rect = None;
                guard.saved_owner_plugin_id = None;
            }
        }

        let added_width_logical = if expanded {
            ((added_px as f64) / sx).floor() as i32
        } else {
            0
        };
        Ok(NativeHostFitResult {
            expanded,
            added_width_logical,
            work_area_capped,
        })
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, viewport_width);
        Ok(NativeHostFitResult {
            expanded: false,
            added_width_logical: 0,
            work_area_capped: false,
        })
    }
}

pub fn hide_for_host_minimize(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        // Called on the UI thread: snapshot the HWND, release the lock, then use the
        // non-blocking ShowWindowAsync so a busy external app can never freeze the host.
        let hwnd = app
            .try_state::<NativeDockState>()
            .and_then(|state| state.lock().hwnd);
        if let Some(hwnd) = hwnd {
            if win::is_valid_hwnd(hwnd) {
                win::hide_window(hwnd);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

pub fn detach(
    app: &AppHandle,
    data_dir: &Path,
    plugin_id: Option<&str>,
    restore_focus: bool,
    hide_target: bool,
    restore_host_bounds: bool,
) -> Result<NativeWindowDockStatus, String> {
    let target_pid = plugin_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref pid) = target_pid {
        if !is_valid_plugin_id(pid) {
            return Err(format!("非法的插件 ID 或保留核心引擎: {}", pid));
        }
    }

    let mut detached_pid: Option<String> = None;
    #[cfg(target_os = "windows")]
    {
        let mut hwnd_to_handle: Option<isize> = None;
        let mut owner_rect_to_restore: Option<SavedOwnerRect> = None;
        if let Some(state) = app.try_state::<NativeDockState>() {
            let mut guard = state.lock();
            // Cancel any in-flight attach so it never docks after the user switched away.
            guard.attach_epoch = guard.attach_epoch.wrapping_add(1);
            let (pid_out, hwnd_out, rect_out) = if hide_target {
                guard.park_active_window(target_pid.as_deref())
            } else {
                guard.pop_out_window(target_pid.as_deref())
            };
            detached_pid = pid_out;
            hwnd_to_handle = hwnd_out;
            owner_rect_to_restore = rect_out;
        }
        // Perform Win32 park/detach & owner window restore outside the lock to prevent WM_SIZE deadlock
        if let Some(hwnd) = hwnd_to_handle {
            if win::is_valid_hwnd(hwnd) {
                if hide_target {
                    win::park_hidden_window(hwnd);
                } else {
                    win::detach_window(hwnd, restore_focus);
                }
            }
        }
        if restore_host_bounds {
            if let (Some(orig), Some((owner_hwnd, _))) =
                (owner_rect_to_restore, main_owner_hwnd_and_scale(app))
            {
                win::restore_owner_rect_if_normal(owner_hwnd, orig);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (restore_focus, hide_target, restore_host_bounds);
    }

    if let Some(ref pid) = target_pid {
        if let Ok(spec) = resolve_plugin_dock_spec(data_dir, pid) {
            return Ok(build_status_for_spec(app, pid, &spec));
        }
        return Ok(NativeWindowDockStatus {
            plugin_id: pid.clone(),
            supported: cfg!(target_os = "windows"),
            installed: false,
            exe_found: false,
            cli_found: false,
            running: false,
            docked: false,
            visible: false,
            locked: false,
            hwnd: None,
            dock_mode: "inside".to_string(),
            clamped: false,
            min_width: None,
            min_height: None,
        });
    }

    Ok(NativeWindowDockStatus {
        plugin_id: detached_pid.unwrap_or_default(),
        supported: cfg!(target_os = "windows"),
        installed: false,
        exe_found: false,
        cli_found: false,
        running: false,
        docked: false,
        visible: false,
        locked: false,
        hwnd: None,
        dock_mode: "inside".to_string(),
        clamped: false,
        min_width: None,
        min_height: None,
    })
}

pub fn detach_all(app: &AppHandle, restore_focus: bool, restore_host_bounds: bool) {
    #[cfg(target_os = "windows")]
    {
        let mut active_hwnd: Option<isize> = None;
        let mut parked_list: Vec<ParkedWindow> = Vec::new();
        let mut owner_rect_to_restore: Option<SavedOwnerRect> = None;
        if let Some(state) = app.try_state::<NativeDockState>() {
            let mut guard = state.lock();
            guard.attach_epoch = guard.attach_epoch.wrapping_add(1);
            let (h, parked, rect) = guard.drain_all_for_exit();
            active_hwnd = h;
            parked_list = parked;
            owner_rect_to_restore = rect;
        }
        if let Some(hwnd) = active_hwnd {
            if win::is_valid_hwnd(hwnd) {
                win::detach_window(hwnd, restore_focus);
            }
        }
        for parked in parked_list {
            win::release_parked_on_exit(parked);
        }
        if restore_host_bounds {
            if let (Some(orig), Some((owner_hwnd, _))) =
                (owner_rect_to_restore, main_owner_hwnd_and_scale(app))
            {
                win::restore_owner_rect_if_normal(owner_hwnd, orig);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, restore_focus, restore_host_bounds);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_dock_spec_validation_blocks_traversal_and_enforces_enabled_plugin() {
        let dir = std::env::temp_dir().join(format!(
            "ade_ndock_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let reg = dir.join("registry");
        std::fs::create_dir_all(&reg).unwrap();

        std::fs::write(
            reg.join("tools.json"),
            serde_json::to_string_pretty(&json!({
                "tools": {
                    "orlo-runtime": {
                        "enabled": true,
                        "native_dock": { "exe_names": ["wf.exe"] }
                    },
                    "disabled-dock": {
                        "enabled": false,
                        "native_dock": { "exe_names": ["demo.exe"] }
                    },
                    "bad-traversal": {
                        "enabled": true,
                        "native_dock": {
                            "exe_names": ["demo.exe"],
                            "search_subpaths": ["../Windows/System32/cmd.exe"]
                        }
                    },
                    "bad-abs": {
                        "enabled": true,
                        "native_dock": {
                            "exe_names": ["demo.exe"],
                            "search_subpaths": ["C:/Windows/System32/cmd.exe"]
                        }
                    },
                    "bad-exe-slash": {
                        "enabled": true,
                        "native_dock": {
                            "exe_names": ["dir/demo.exe"]
                        }
                    },
                    "good-dock": {
                        "enabled": true,
                        "native_dock": {
                            "exe_names": ["sample-app.exe"],
                            "window_classes": ["SampleWindowClass"],
                            "search_subpaths": ["Vendor/SampleApp/sample-app.exe"],
                            "cli_versioned_parent": "Vendor/SampleApp",
                            "cli_exe_name": "sample-cli.exe",
                            "launch_args": ["--new-window"]
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        assert!(resolve_plugin_dock_spec(&dir, "orlo-runtime").is_err());
        assert!(resolve_plugin_dock_spec(&dir, "unknown-plugin").is_err());
        assert!(resolve_plugin_dock_spec(&dir, "disabled-dock").is_err());
        assert!(resolve_plugin_dock_spec(&dir, "bad-traversal").is_err());
        assert!(resolve_plugin_dock_spec(&dir, "bad-abs").is_err());
        assert!(resolve_plugin_dock_spec(&dir, "bad-exe-slash").is_err());

        let spec = resolve_plugin_dock_spec(&dir, "good-dock").unwrap();
        assert_eq!(spec.normalized_exe_names_lower(), vec!["sample-app.exe"]);
        assert_eq!(spec.launch_args, vec!["--new-window"]);

        let fake_root = dir.join("fake_progfiles");
        let app_dir = fake_root.join("Vendor").join("SampleApp");
        let v1_dir = app_dir.join("1.0.0");
        let v2_dir = app_dir.join("1.2.0");
        std::fs::create_dir_all(&v1_dir).unwrap();
        std::fs::create_dir_all(&v2_dir).unwrap();
        std::fs::write(app_dir.join("sample-app.exe"), b"exe").unwrap();
        std::fs::write(v1_dir.join("sample-cli.exe"), b"cli1").unwrap();
        std::fs::write(v2_dir.join("sample-cli.exe"), b"cli2").unwrap();

        let (exe_p, cli_p) = discover_spec_paths_with_roots(&spec, &[fake_root]);
        assert_eq!(exe_p, Some(app_dir.join("sample-app.exe")));
        assert_eq!(cli_p, Some(v2_dir.join("sample-cli.exe")));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn launch_args_validation_rejects_control_chars_empty_and_overflow() {
        let base = NativeDockSpec {
            exe_names: vec!["sample-app.exe".to_string()],
            ..Default::default()
        };
        assert!(base.validate().is_ok());

        let mut ok_args = base.clone();
        ok_args.launch_args = vec!["--new-window".to_string(), "--profile=work".to_string()];
        assert!(ok_args.validate().is_ok());

        // Reject control characters (\0, \r, \n) and empty strings
        for bad in ["", "   ", "--flag\0bad", "--flag\nbad", "--flag\rbad"] {
            let mut s = base.clone();
            s.launch_args = vec![bad.to_string()];
            assert!(s.validate().is_err(), "expected invalid launch_arg: {:?}", bad);
        }

        // Reject > 256-char argument
        let mut too_long = base.clone();
        too_long.launch_args = vec!["a".repeat(257)];
        assert!(too_long.validate().is_err());

        // Reject > 16 arguments
        let mut too_many = base.clone();
        too_many.launch_args = (0..17).map(|i| format!("--arg{}", i)).collect();
        assert!(too_many.validate().is_err());
    }

    #[test]
    fn viewport_to_client_scale_mapping_achieves_zero_px_error_under_dpi_and_zoom() {
        // 2560x1400 physical Win32 client area at 125% DPI + 0.85x WebView zoom:
        // effective ratio = 1.25 * 0.85 = 1.0625 => CSS viewport = 2409.41176 x 1317.64706
        let eff_scale = 1.25_f64 * 0.85_f64;
        let client_w = 2560;
        let client_h = 1400;
        let vw = (client_w as f64) / eff_scale;
        let vh = (client_h as f64) / eff_scale;

        // Right split pane occupies exact right half x = 1280..2560, y = 48..1400 in physical pixels
        let rect = LogicalRect {
            x: 1280.0 / eff_scale,
            y: 48.0 / eff_scale,
            width: 1280.0 / eff_scale,
            height: 1352.0 / eff_scale,
            viewport_width: Some(vw),
            viewport_height: Some(vh),
        };

        let (px, py, pw, ph, sx, sy) =
            map_logical_rect_to_physical(rect, 100, 40, client_w, client_h, 1.25);
        assert!((sx - eff_scale).abs() < 1e-9);
        assert!((sy - eff_scale).abs() < 1e-9);
        assert_eq!(px, 100 + 1280);
        assert_eq!(py, 40 + 48);
        assert_eq!(pw, 1280);
        assert_eq!(ph, 1352);

        // Fallback when viewport dimensions are omitted uses Win32 DPI scale directly
        let legacy_rect = LogicalRect {
            x: 500.0,
            y: 40.0,
            width: 560.0,
            height: 800.0,
            viewport_width: None,
            viewport_height: None,
        };
        let (lpx, lpy, lpw, lph, lsx, lsy) =
            map_logical_rect_to_physical(legacy_rect, 0, 0, client_w, client_h, 1.25);
        assert_eq!((lsx, lsy), (1.25, 1.25));
        assert_eq!((lpx, lpy, lpw, lph), (625, 50, 700, 1000));
    }

    #[test]
    fn candidate_ranking_prefers_fitting_compact_window_over_oversized_welcome_window() {
        let oversized_welcome = CandidateWindow {
            hwnd: 1705574,
            iconic: false,
            min_vis_w: 1143,
            min_vis_h: 761,
        };
        let compact_taskspace = CandidateWindow {
            hwnd: 2200100,
            iconic: false,
            min_vis_w: 643,
            min_vis_h: 94,
        };
        let iconic_compact = CandidateWindow {
            hwnd: 3300200,
            iconic: true,
            min_vis_w: 643,
            min_vis_h: 94,
        };

        // At 125% DPI, 560 logical px = 700 physical px: 643x94 fits, 1143x761 does not!
        let sel = rank_target_candidates(
            &[oversized_welcome, compact_taskspace, iconic_compact],
            700,
            1000,
            None,
        );
        assert_eq!(sel.best_fitting, Some(2200100));
        assert_eq!(sel.best_oversized, Some(1705574));
        assert_eq!(sel.all_existing_hwnds.len(), 3);

        // If only oversized visible + fitting iconic exist, pick fitting iconic window!
        let sel_iconic =
            rank_target_candidates(&[oversized_welcome, iconic_compact], 700, 1000, None);
        assert_eq!(sel_iconic.best_fitting, Some(3300200));
        assert_eq!(sel_iconic.best_oversized, Some(1705574));

        // Ultra-narrow slot (500 physical px): neither fits, pick smallest oversized (643 over 1143)
        let sel_narrow =
            rank_target_candidates(&[oversized_welcome, compact_taskspace], 500, 1000, None);
        assert_eq!(sel_narrow.best_fitting, None);
        assert_eq!(sel_narrow.best_oversized, Some(2200100));

        // If preferred_hwnd fits, preserve it instead of jumping to another fitting window
        let second_compact = CandidateWindow {
            hwnd: 4400300,
            iconic: false,
            min_vis_w: 650,
            min_vis_h: 94,
        };
        let sel_pref = rank_target_candidates(
            &[compact_taskspace, second_compact],
            700,
            1000,
            Some(4400300),
        );
        assert_eq!(sel_pref.best_fitting, Some(4400300));
    }

    #[test]
    fn compute_host_expansion_rect_handles_right_expand_shift_left_cap_and_noop() {
        // 1. Normal right-side expand with plenty of monitor work-area room (e.g. 1727px -> 1877px on 2560px)
        let (left, w, added, capped) =
            compute_host_expansion_rect(100, 50, 1827, 1100, 150, 0, 2560);
        assert_eq!((left, w, added, capped), (100, 1877, 150, false));

        // 2. Near-right-edge expand shifts window left to stay cleanly inside [work_left, work_right]
        let (left2, w2, added2, capped2) =
            compute_host_expansion_rect(1000, 50, 2500, 1100, 200, 0, 2560);
        assert_eq!((left2, w2, added2, capped2), (860, 1700, 200, false));
        assert_eq!(left2 + w2, 2560);

        // 3. Work-area capped expand fills full work area width and reports work_area_capped = true
        let (left3, w3, added3, capped3) =
            compute_host_expansion_rect(100, 50, 2300, 1100, 500, 0, 2560);
        assert_eq!((left3, w3, added3, capped3), (0, 2560, 360, true));

        // 4. Already wide enough (extra_px <= 0): no movement, no expansion
        let (left4, w4, added4, capped4) =
            compute_host_expansion_rect(180, 50, 1900, 1100, 0, 0, 2560);
        assert_eq!((left4, w4, added4, capped4), (180, 1720, 0, false));

        // 5. Already spanning full work area with positive request: never shrinks, reports capped
        let (left5, w5, added5, capped5) =
            compute_host_expansion_rect(0, 0, 2560, 1400, 120, 0, 2560);
        assert_eq!((left5, w5, added5, capped5), (0, 2560, 0, true));
    }

    #[test]
    fn parked_window_bookkeeping_handles_park_reuse_pop_out_and_exit_drain() {
        let mut inner = DockInner::default();
        let orig_rect = SavedOwnerRect {
            left: 100,
            top: 40,
            right: 1480,
            bottom: 940,
        };

        // 1. Active docked window launched by host -> park on collapse -> preserves launched_by_us & restores host rect
        inner.active_plugin_id = Some("sample-plugin".to_string());
        inner.hwnd = Some(1001);
        inner.launched_by_us = true;
        inner.visible = true;
        inner.locked = true;
        inner.saved_owner_rect = Some(orig_rect);
        inner.saved_owner_plugin_id = Some("sample-plugin".to_string());

        let (pid, parked_hwnd, restored_rect) = inner.park_active_window(Some("sample-plugin"));
        assert_eq!(pid.as_deref(), Some("sample-plugin"));
        assert_eq!(parked_hwnd, Some(1001));
        assert_eq!(restored_rect, Some(orig_rect));
        assert!(inner.active_plugin_id.is_none());
        assert!(inner.hwnd.is_none());
        assert!(!inner.visible);
        assert!(!inner.locked);
        assert!(!inner.launched_by_us);
        assert_eq!(
            inner.parked_hwnds.get("sample-plugin"),
            Some(&ParkedWindow {
                hwnd: 1001,
                launched_by_us: true
            })
        );

        // 2. Instant reopen takes parked entry and preserves launched_by_us == true
        let reused = inner.take_parked_for_reattach("sample-plugin");
        assert_eq!(
            reused,
            Some(ParkedWindow {
                hwnd: 1001,
                launched_by_us: true
            })
        );
        assert!(inner.parked_hwnds.is_empty());

        // 3. Re-park a pre-existing user window (launched_by_us = false), then pop-out standalone while parked
        inner.active_plugin_id = Some("sample-plugin".to_string());
        inner.hwnd = Some(2002);
        inner.launched_by_us = false;
        inner.visible = true;
        let _ = inner.park_active_window(Some("sample-plugin"));
        assert_eq!(
            inner.parked_hwnds.get("sample-plugin"),
            Some(&ParkedWindow {
                hwnd: 2002,
                launched_by_us: false
            })
        );

        let (pop_pid, pop_hwnd, pop_rect) = inner.pop_out_window(Some("sample-plugin"));
        assert_eq!(pop_pid.as_deref(), Some("sample-plugin"));
        assert_eq!(pop_hwnd, Some(2002));
        assert_eq!(pop_rect, None);
        assert!(inner.parked_hwnds.is_empty());

        // 4. Exit drain collects active window + all parked windows and clears map cleanly
        inner.parked_hwnds.insert(
            "plugin-a".to_string(),
            ParkedWindow {
                hwnd: 3003,
                launched_by_us: true,
            },
        );
        inner.parked_hwnds.insert(
            "plugin-b".to_string(),
            ParkedWindow {
                hwnd: 4004,
                launched_by_us: false,
            },
        );
        inner.active_plugin_id = Some("plugin-c".to_string());
        inner.hwnd = Some(5005);
        inner.launched_by_us = false;
        inner.saved_owner_rect = Some(orig_rect);

        let (active_h, mut drained_parked, exit_rect) = inner.drain_all_for_exit();
        drained_parked.sort_by_key(|p| p.hwnd);
        assert_eq!(active_h, Some(5005));
        assert_eq!(exit_rect, Some(orig_rect));
        assert_eq!(
            drained_parked,
            vec![
                ParkedWindow {
                    hwnd: 3003,
                    launched_by_us: true
                },
                ParkedWindow {
                    hwnd: 4004,
                    launched_by_us: false
                }
            ]
        );
        assert!(inner.parked_hwnds.is_empty());
        assert!(inner.active_plugin_id.is_none());
        assert!(inner.hwnd.is_none());
    }
}
