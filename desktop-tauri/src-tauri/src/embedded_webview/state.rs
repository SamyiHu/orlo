//! Pure state structures, bounds math, plugin validation cache, dialog/download queues, and script builders.

use crate::native_dock::{compute_viewport_scales, LogicalRect};
use orlo_core::embedded_browser::{sanitize_space_id, BrowserViewportConfig};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Maximum number of AI/user screenshot PNGs retained under `runs/browser_captures`.
pub(super) const MAX_BROWSER_CAPTURES: usize = 200;
/// Upper bound on concurrently open embedded tabs (guards against `window.open` floods).
pub(super) const MAX_EMBEDDED_TABS: usize = 48;
/// Maximum number of recent download entries retained in memory.
pub(super) const MAX_DOWNLOAD_HISTORY: usize = 20;
/// Maximum number of recent intercepted JS dialog records retained in memory.
pub(super) const MAX_DIALOG_HISTORY: usize = 20;
/// The embedded webview is hidden when its visible (owner-clipped) rect is smaller than this.
pub(super) const EMBEDDED_MIN_VISIBLE_PX: f64 = 40.0;
/// TTL for cached `validate_plugin` results (re-stat registry files after it expires).
pub(super) const PLUGIN_VALIDATION_TTL: Duration = Duration::from_millis(2000);
pub(super) const DEFAULT_TAB_RECT: LogicalRect = LogicalRect {
    x: 400.0,
    y: 80.0,
    width: 600.0,
    height: 600.0,
    viewport_width: None,
    viewport_height: None,
};

pub(super) const EMBEDDED_EVENT_NAME: &str = "wf:embedded-webview-event";
pub(super) const LOCK_TOKEN_PLACEHOLDER: &str = "__WF_LOCK_TOKEN__";
pub(super) const INIT_SCRIPT_TEMPLATE: &str = include_str!("init_script.js");

/// Renders the page helper with a per-session random lock token (JSON-encoded string literal).
pub fn build_init_script(lock_token: &str) -> String {
    let tok = serde_json::to_string(lock_token).unwrap_or_else(|_| "\"\"".to_string());
    INIT_SCRIPT_TEMPLATE.replacen(LOCK_TOKEN_PLACEHOLDER, &tok, 1)
}

#[derive(Debug, Clone, Serialize)]
pub struct EmbeddedWebviewTab {
    pub tab_id: String,
    pub space: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    #[serde(default)]
    pub can_go_back: bool,
    #[serde(default)]
    pub can_go_forward: bool,
    pub console_error_count: u32,
    pub viewport: BrowserViewportConfig,
}

/// Download observed in an embedded tab.
/// `state` is `"started"`, `"finished"`, or `"failed"`; `seq` increments per new download.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct EmbeddedDownloadInfo {
    pub seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub url: String,
    pub file_name: String,
    pub path: String,
    pub state: String,
    /// Unix epoch milliseconds of the latest state change.
    pub ts: u64,
}

/// Intercepted native JavaScript dialog (`alert` / `confirm` / `prompt` / `beforeunload`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct EmbeddedDialogInfo {
    pub seq: u64,
    pub tab_id: String,
    pub kind: String,
    pub url: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_text: String,
    pub accepted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_text: Option<String>,
    pub ts: u64,
}

/// Policy applied automatically when WebView2 fires `ScriptDialogOpening`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DialogPolicyConfig {
    /// `"auto"` (accept `alert`, dismiss `confirm`/`prompt`/`beforeunload`), `"accept"`, or `"dismiss"`.
    pub mode: String,
    pub prompt_text: Option<String>,
}

impl Default for DialogPolicyConfig {
    fn default() -> Self {
        Self {
            mode: "auto".to_string(),
            prompt_text: None,
        }
    }
}

impl DialogPolicyConfig {
    pub fn decide(&self, kind: &str, default_text: &str) -> (bool, Option<String>) {
        match self.mode.as_str() {
            "accept" => {
                let text = if kind == "prompt" {
                    Some(
                        self.prompt_text
                            .clone()
                            .unwrap_or_else(|| default_text.to_string()),
                    )
                } else {
                    None
                };
                (true, text)
            }
            "dismiss" => (false, None),
            _ => {
                // Safe default ("auto"): acknowledge informational alert() so page doesn't stall,
                // dismiss confirm/prompt/beforeunload to avoid unintended destructive actions.
                if kind == "alert" {
                    (true, None)
                } else {
                    (false, None)
                }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EmbeddedWebviewState {
    pub supported: bool,
    pub active_space: String,
    pub spaces: Vec<String>,
    pub active_tab_id: Option<String>,
    pub tabs: Vec<EmbeddedWebviewTab>,
    pub visible: bool,
    pub locked: bool,
    pub picker_active: bool,
    pub console_error_count: u32,
    /// Viewport config of the active tab (or default viewport when no tab is open).
    pub viewport: BrowserViewportConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_download: Option<EmbeddedDownloadInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub downloads: Vec<EmbeddedDownloadInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recent_dialogs: Vec<EmbeddedDialogInfo>,
    pub dialog_policy: String,
}

#[derive(Debug, Clone)]
pub(super) struct TabRecord {
    pub tab_id: String,
    pub label: String,
    pub space: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub console_error_count: u32,
    pub viewport: BrowserViewportConfig,
    pub measured_overflow_width: Option<f64>,
    pub last_applied_zoom: Option<f64>,
    pub ax_refs: HashMap<String, i64>,
}

impl TabRecord {
    pub fn to_public(&self) -> EmbeddedWebviewTab {
        EmbeddedWebviewTab {
            tab_id: self.tab_id.clone(),
            space: self.space.clone(),
            url: self.url.clone(),
            title: self.title.clone(),
            loading: self.loading,
            can_go_back: self.can_go_back,
            can_go_forward: self.can_go_forward,
            console_error_count: self.console_error_count,
            viewport: self.viewport.clone(),
        }
    }
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Best-effort download file name from the destination path, falling back to the URL's last
/// non-empty path segment, then `"download"`.
pub(super) fn download_file_name(path: Option<&Path>, url: &str) -> String {
    if let Some(name) = path
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    url::Url::parse(url)
        .ok()
        .and_then(|u| {
            u.path_segments()
                .and_then(|segs| segs.filter(|s| !s.is_empty()).last().map(str::to_string))
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "download".to_string())
}

/// Maps a CSS `LogicalRect` into owner-client physical pixels and intersects it with the owner
/// client area `[0, client_w] x [0, client_h]` (shrinking width/height instead of only clamping
/// the origin). Returns `None` (=> hide) when the visible intersection is smaller than
/// `EMBEDDED_MIN_VISIBLE_PX` in either dimension. No forced minimum size is applied.
pub(crate) fn compute_embedded_physical_rect(
    rect: LogicalRect,
    client_w: i32,
    client_h: i32,
    fallback_scale: f64,
) -> Option<(i32, i32, u32, u32)> {
    if client_w <= 0 || client_h <= 0 {
        return None;
    }
    if ![rect.x, rect.y, rect.width, rect.height]
        .iter()
        .all(|v| v.is_finite())
        || rect.width <= 0.0
        || rect.height <= 0.0
    {
        return None;
    }
    let (sx, sy) = compute_viewport_scales(rect, client_w, client_h, fallback_scale);
    let cw = client_w as f64;
    let ch = client_h as f64;
    let left = (rect.x * sx).round().clamp(0.0, cw);
    let top = (rect.y * sy).round().clamp(0.0, ch);
    let right = ((rect.x + rect.width) * sx).round().clamp(0.0, cw);
    let bottom = ((rect.y + rect.height) * sy).round().clamp(0.0, ch);
    let w = right - left;
    let h = bottom - top;
    if w < EMBEDDED_MIN_VISIBLE_PX || h < EMBEDDED_MIN_VISIBLE_PX {
        return None;
    }
    Some((left as i32, top as i32, w as u32, h as u32))
}

#[derive(Debug)]
pub(super) struct EmbeddedInner {
    pub active_space: String,
    pub spaces: BTreeSet<String>,
    pub active_tab_id: Option<String>,
    pub tabs: Vec<TabRecord>,
    pub last_rect: Option<LogicalRect>,
    pub visible: bool,
    pub locked: bool,
    pub picker_active: bool,
    /// Template viewport inherited by newly created tabs and reported when no tab is active.
    pub default_viewport: BrowserViewportConfig,
    pub resize_probe_gen: u64,
    pub next_seq: u64,
    pub last_bounds_owner: Option<String>,
    pub last_bounds_seq: u64,
    pub last_applied_active: Option<String>,
    pub last_applied_bounds: Option<(i32, i32, u32, u32)>,
    pub last_applied_visible: bool,
    pub downloads: VecDeque<EmbeddedDownloadInfo>,
    pub next_download_seq: u64,
    pub dialog_policy: DialogPolicyConfig,
    pub recent_dialogs: VecDeque<EmbeddedDialogInfo>,
    pub next_dialog_seq: u64,
}

impl EmbeddedInner {
    pub fn new_with_discovered_spaces(data_dir: &Path) -> Self {
        let mut spaces = BTreeSet::new();
        spaces.insert("default".to_string());
        let profiles_dir = data_dir.join("runs").join("browser_profiles");
        if let Ok(rd) = std::fs::read_dir(&profiles_dir) {
            for ent in rd.flatten() {
                if ent.path().is_dir() {
                    if let Some(name) = ent.file_name().to_str() {
                        if let Ok(clean) = sanitize_space_id(name) {
                            spaces.insert(clean);
                        }
                    }
                }
            }
        }
        Self {
            active_space: "default".to_string(),
            spaces,
            active_tab_id: None,
            tabs: Vec::new(),
            last_rect: None,
            visible: false,
            locked: false,
            picker_active: false,
            default_viewport: BrowserViewportConfig::default(),
            resize_probe_gen: 0,
            next_seq: 1,
            last_bounds_owner: None,
            last_bounds_seq: 0,
            last_applied_active: None,
            last_applied_bounds: None,
            last_applied_visible: false,
            downloads: VecDeque::new(),
            next_download_seq: 1,
            dialog_policy: DialogPolicyConfig::default(),
            recent_dialogs: VecDeque::new(),
            next_dialog_seq: 1,
        }
    }

    pub fn alloc_tab_id(&mut self) -> (String, String) {
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let tab_id = format!("tab_{}", seq);
        let label = format!("wf_emb_{}", tab_id);
        (tab_id, label)
    }

    /// Validates and advances the monotonic bounds sequence. Switching to a different plugin
    /// owner resets the watermark so a newly mounted plugin's bounds are never discarded.
    pub fn accept_bounds_seq(&mut self, owner: Option<&str>, seq: Option<u64>) -> bool {
        let clean_owner = owner.map(str::trim).filter(|s| !s.is_empty());
        if let Some(own) = clean_owner {
            if self.last_bounds_owner.as_deref() != Some(own) {
                self.last_bounds_owner = Some(own.to_string());
                self.last_bounds_seq = seq.unwrap_or(0);
                return true;
            }
        }
        if let Some(s) = seq {
            if s < self.last_bounds_seq {
                return false;
            }
            self.last_bounds_seq = s;
        }
        true
    }

    pub fn active_tab(&self) -> Option<&TabRecord> {
        let tid = self.active_tab_id.as_deref()?;
        self.tabs.iter().find(|t| t.tab_id == tid)
    }

    pub fn resolve_tab(&self, tab_id: Option<&str>) -> Option<&TabRecord> {
        if let Some(tid) = tab_id.map(str::trim).filter(|s| !s.is_empty()) {
            self.tabs.iter().find(|t| t.tab_id == tid)
        } else {
            self.active_tab()
        }
    }

    pub fn tab_viewport(&self, tab_id: Option<&str>) -> BrowserViewportConfig {
        self.resolve_tab(tab_id)
            .map(|t| t.viewport.clone())
            .unwrap_or_else(|| self.default_viewport.clone())
    }

    /// Removes a tab record, re-selecting the most recent tab of the active space when needed.
    pub fn remove_tab(&mut self, tab_id: &str) -> Option<TabRecord> {
        let idx = self.tabs.iter().position(|t| t.tab_id == tab_id)?;
        let removed = self.tabs.remove(idx);
        if self.active_tab_id.as_deref() == Some(tab_id) {
            self.picker_active = false;
            let active_sp = self.active_space.clone();
            self.active_tab_id = self
                .tabs
                .iter()
                .rev()
                .find(|t| t.space == active_sp)
                .map(|t| t.tab_id.clone());
        }
        Some(removed)
    }

    pub fn alloc_download_seq(&mut self) -> u64 {
        let seq = self.next_download_seq;
        self.next_download_seq = self.next_download_seq.saturating_add(1);
        seq
    }

    pub fn latest_download_seq(&self) -> u64 {
        self.downloads.back().map(|d| d.seq).unwrap_or(0)
    }

    pub fn record_download_requested(
        &mut self,
        tab_id: &str,
        url: &str,
        destination: &Path,
        ts: u64,
    ) {
        let seq = self.alloc_download_seq();
        self.downloads.push_back(EmbeddedDownloadInfo {
            seq,
            tab_id: Some(tab_id.to_string()),
            url: url.to_string(),
            file_name: download_file_name(Some(destination), url),
            path: destination.display().to_string(),
            state: "started".to_string(),
            ts,
        });
        while self.downloads.len() > MAX_DOWNLOAD_HISTORY {
            self.downloads.pop_front();
        }
    }

    pub fn record_download_finished(
        &mut self,
        tab_id: &str,
        url: &str,
        path: Option<&Path>,
        success: bool,
        ts: u64,
    ) {
        let state = if success { "finished" } else { "failed" };
        let real_path = path.filter(|p| !p.as_os_str().is_empty());
        if let Some(d) = self
            .downloads
            .iter_mut()
            .rev()
            .find(|d| d.url == url && d.state == "started")
        {
            d.state = state.to_string();
            if let Some(p) = real_path {
                d.path = p.display().to_string();
                d.file_name = download_file_name(Some(p), url);
            }
            d.ts = ts;
            return;
        }
        let seq = self.alloc_download_seq();
        self.downloads.push_back(EmbeddedDownloadInfo {
            seq,
            tab_id: Some(tab_id.to_string()),
            url: url.to_string(),
            file_name: download_file_name(real_path, url),
            path: real_path.map(|p| p.display().to_string()).unwrap_or_default(),
            state: state.to_string(),
            ts,
        });
        while self.downloads.len() > MAX_DOWNLOAD_HISTORY {
            self.downloads.pop_front();
        }
    }

    pub fn record_dialog(
        &mut self,
        tab_id: &str,
        kind: &str,
        url: String,
        message: String,
        default_text: String,
        accepted: bool,
        response_text: Option<String>,
        ts: u64,
    ) -> EmbeddedDialogInfo {
        let seq = self.next_dialog_seq;
        self.next_dialog_seq = self.next_dialog_seq.saturating_add(1);
        let rec = EmbeddedDialogInfo {
            seq,
            tab_id: tab_id.to_string(),
            kind: kind.to_string(),
            url: url.chars().take(400).collect(),
            message: message.chars().take(600).collect(),
            default_text: default_text.chars().take(200).collect(),
            accepted,
            response_text: response_text.map(|s| s.chars().take(200).collect()),
            ts,
        };
        self.recent_dialogs.push_back(rec.clone());
        while self.recent_dialogs.len() > MAX_DIALOG_HISTORY {
            self.recent_dialogs.pop_front();
        }
        rec
    }

    pub fn snapshot_state(&self) -> EmbeddedWebviewState {
        let active = self.active_tab();
        let active_err = active.map(|t| t.console_error_count).unwrap_or(0);
        let active_vp = active
            .map(|t| t.viewport.clone())
            .unwrap_or_else(|| self.default_viewport.clone());
        let tabs: Vec<EmbeddedWebviewTab> = self
            .tabs
            .iter()
            .filter(|t| t.space == self.active_space)
            .map(TabRecord::to_public)
            .collect();
        let mut spaces: Vec<String> = self.spaces.iter().cloned().collect();
        if let Some(pos) = spaces.iter().position(|s| s == "default") {
            if pos > 0 {
                spaces.remove(pos);
                spaces.insert(0, "default".to_string());
            }
        }
        EmbeddedWebviewState {
            supported: cfg!(target_os = "windows"),
            active_space: self.active_space.clone(),
            spaces,
            active_tab_id: self.active_tab_id.clone(),
            tabs,
            visible: self.visible,
            locked: self.locked,
            picker_active: self.picker_active,
            console_error_count: active_err,
            viewport: active_vp,
            last_download: self.downloads.back().cloned(),
            downloads: self.downloads.iter().cloned().collect(),
            recent_dialogs: self.recent_dialogs.iter().cloned().collect(),
            dialog_policy: self.dialog_policy.mode.clone(),
        }
    }
}

pub fn is_valid_plugin_id(raw: &str) -> bool {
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

/// Legacy wrapper kept for non-CDP fallback/compatibility tests.
/// Production `EmbeddedWebviewManager::eval` uses CDP `Runtime.evaluate` (bypassing page CSP).
#[allow(dead_code)]
pub fn build_eval_wrapper_script(script: &str) -> String {
    let src_json = serde_json::to_string(script).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "(function(){{ var __src = {}; try {{ var __fn; try {{ __fn = new Function('return (' + __src + ')'); }} catch(_s) {{ __fn = new Function(__src); }} var __r = __fn(); return {{ ok: true, result: __r === undefined ? null : __r }}; }} catch(e) {{ return {{ ok: false, error: String(e && e.message ? e.message : e) }}; }} }})()",
        src_json
    )
}

/// Parses a CDP `Runtime.evaluate` response into `Ok(value)` or `Err((is_syntax_error, message))`.
pub(super) fn parse_cdp_eval_response(resp: &Value) -> Result<Value, (bool, String)> {
    if let Some(ex) = resp.get("exceptionDetails") {
        let ex_obj = ex.get("exception");
        let desc = ex_obj
            .and_then(|o| o.get("description"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                ex_obj
                    .and_then(|o| o.get("value"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| ex.get("text").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
            .unwrap_or("JS 执行异常");
        let class_name = ex_obj
            .and_then(|o| o.get("className"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let is_syntax = class_name == "SyntaxError"
            || desc.starts_with("SyntaxError")
            || desc.contains("SyntaxError:");
        return Err((is_syntax, desc.to_string()));
    }
    let Some(res) = resp.get("result") else {
        return Ok(Value::Null);
    };
    if let Some(val) = res.get("value") {
        return Ok(val.clone());
    }
    let ty = res.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if ty == "undefined" {
        return Ok(Value::Null);
    }
    if let Some(unser) = res.get("unserializableValue").and_then(|v| v.as_str()) {
        return Ok(Value::String(unser.to_string()));
    }
    if let Some(desc) = res.get("description").and_then(|v| v.as_str()) {
        return Ok(Value::String(desc.to_string()));
    }
    Ok(Value::Null)
}

/// Validates that `plugin_id` is an enabled non-core plugin declaring `embedded_webview.enabled == true`.
pub fn validate_embedded_webview_plugin(data_dir: &Path, plugin_id: &str) -> Result<String, String> {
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
        return Err(format!("插件 '{}' 未启用，无法使用内置 WebView2 浏览器", tid));
    }
    let enabled_ew = cfg
        .get("embedded_webview")
        .and_then(|v| v.as_object())
        .map(|o| o.get("enabled").and_then(|b| b.as_bool()).unwrap_or(true))
        .unwrap_or(false);
    if !enabled_ew {
        return Err(format!("插件 '{}' 未声明启用的 embedded_webview 能力", tid));
    }
    Ok(tid.to_string())
}

/// `(mtime, len)` of `registry/tools.json` and `registry/local.overrides.json`.
pub(super) type RegistryStamp = [Option<(SystemTime, u64)>; 2];

fn registry_stamp(data_dir: &Path) -> RegistryStamp {
    let reg = data_dir.join("registry");
    let stat = |name: &str| {
        std::fs::metadata(reg.join(name))
            .ok()
            .and_then(|m| Some((m.modified().ok()?, m.len())))
    };
    [stat("tools.json"), stat("local.overrides.json")]
}

/// Caches `validate_embedded_webview_plugin` results so per-frame commands (`sync_bounds`)
/// avoid disk reads + JSON parsing. Results are invalidated when registry mtimes/sizes change
/// (checked at most once per `PLUGIN_VALIDATION_TTL`).
#[derive(Default)]
pub(super) struct PluginValidationCache {
    checked_at: Option<Instant>,
    stamp: Option<RegistryStamp>,
    results: HashMap<String, Result<String, String>>,
}

impl PluginValidationCache {
    pub fn validate(
        &mut self,
        data_dir: &Path,
        plugin_id: &str,
        now: Instant,
    ) -> Result<String, String> {
        let fresh = self
            .checked_at
            .map(|t| now.saturating_duration_since(t) < PLUGIN_VALIDATION_TTL)
            .unwrap_or(false);
        if !fresh {
            let stamp = registry_stamp(data_dir);
            if self.stamp.as_ref() != Some(&stamp) {
                self.results.clear();
                self.stamp = Some(stamp);
            }
            self.checked_at = Some(now);
        }
        let key = plugin_id.trim().to_string();
        if let Some(r) = self.results.get(&key) {
            return r.clone();
        }
        let r = validate_embedded_webview_plugin(data_dir, plugin_id);
        if self.results.len() >= 32 {
            self.results.clear();
        }
        self.results.insert(key, r.clone());
        r
    }
}

pub(super) fn parse_key_combo(raw: &str) -> (String, i32, Vec<(&'static str, &'static str, i32)>) {
    let trimmed = raw.trim();
    if trimmed == "+" || !trimmed.contains('+') {
        return (trimmed.to_string(), 0, Vec::new());
    }
    let parts: Vec<&str> = trimmed
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() <= 1 {
        return (trimmed.to_string(), 0, Vec::new());
    }
    let mut mod_bits = 0i32;
    let mut mods: Vec<(&'static str, &'static str, i32)> = Vec::new();
    for p in &parts[..parts.len() - 1] {
        match p.to_ascii_lowercase().as_str() {
            "alt" | "option" => {
                if (mod_bits & 1) == 0 {
                    mod_bits |= 1;
                    mods.push(("Alt", "AltLeft", 18));
                }
            }
            "ctrl" | "control" => {
                if (mod_bits & 2) == 0 {
                    mod_bits |= 2;
                    mods.push(("Control", "ControlLeft", 17));
                }
            }
            "meta" | "cmd" | "command" | "super" => {
                if (mod_bits & 4) == 0 {
                    mod_bits |= 4;
                    mods.push(("Meta", "MetaLeft", 91));
                }
            }
            "shift" => {
                if (mod_bits & 8) == 0 {
                    mod_bits |= 8;
                    mods.push(("Shift", "ShiftLeft", 16));
                }
            }
            _ => {}
        }
    }
    let main_key = parts.last().copied().unwrap_or(trimmed).to_string();
    (main_key, mod_bits, mods)
}

pub(super) fn map_key_to_cdp(key: &str) -> (i32, String, Option<String>) {
    let named = |vk: i32, code: &str, text: Option<&str>| {
        (vk, code.to_string(), text.map(|t| t.to_string()))
    };
    match key {
        "Enter" => named(13, "Enter", Some("\r")),
        "Tab" => named(9, "Tab", None),
        "Escape" | "Esc" => named(27, "Escape", None),
        "Backspace" => named(8, "Backspace", None),
        "Delete" => named(46, "Delete", None),
        "ArrowUp" => named(38, "ArrowUp", None),
        "ArrowDown" => named(40, "ArrowDown", None),
        "ArrowLeft" => named(37, "ArrowLeft", None),
        "ArrowRight" => named(39, "ArrowRight", None),
        "Home" => named(36, "Home", None),
        "End" => named(35, "End", None),
        "PageUp" => named(33, "PageUp", None),
        "PageDown" => named(34, "PageDown", None),
        " " | "Space" => named(32, "Space", Some(" ")),
        _ => {
            let mut chars = key.chars();
            match (chars.next(), chars.next()) {
                // Single printable character: Windows VK codes for A-Z / 0-9 are the
                // uppercase ASCII values (lowercase 'a' = 97 would be VK_NUMPAD1).
                (Some(c), None) if c.is_ascii_alphabetic() => (
                    c.to_ascii_uppercase() as i32,
                    format!("Key{}", c.to_ascii_uppercase()),
                    Some(c.to_string()),
                ),
                (Some(c), None) if c.is_ascii_digit() => {
                    (c as i32, format!("Digit{}", c), Some(c.to_string()))
                }
                (Some(c), None) if !c.is_control() => (0, String::new(), Some(c.to_string())),
                _ => (0, String::new(), None),
            }
        }
    }
}
