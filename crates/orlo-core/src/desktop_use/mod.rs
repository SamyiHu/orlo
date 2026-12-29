//! Generic pure-Rust Desktop Computer-Use protocol, safety guards, normalized `[0..1000]`
//! coordinate math, software SoM/grid/crosshair PNG renderer, and Win32 UIA/GDI backend.
//!
//! Hard invariants:
//! - Zero hardcoded chip names, customer codes, COM ports, or vendor business rules.
//! - Hard self-exclusion (`std::process::id()` + registered Studio HWNDs + OS credential/password apps)
//!   so an agent can never click Orlo's own L2 approval dialogs.
//! - Generic high-risk action guard (`high_risk_confirmation_required`) with user-extensible keywords
//!   loaded declaratively from `registry/tools.json` / `local.overrides.json`.

#[cfg(target_os = "windows")]
mod win32;

use crate::embedded_browser::prune_capture_dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Scoped read-write token prefix for `/api/desktop/*` routes.
pub const DESKTOP_RW_TOKEN_PREFIX: &str = "wfd_rw_";
/// Scoped read-only token prefix for `/api/desktop/*` routes under `triage` supervision mode.
pub const DESKTOP_RO_TOKEN_PREFIX: &str = "wfd_ro_";

/// Normalized coordinate maximum (`0..=1000`) relative to the target window rect.
pub const NORM_MAX: i32 = 1000;

/// Route allowlist enforced when presenting a `wfd_ro_*` read-only desktop token.
pub fn is_desktop_readonly_route_allowed(method: &str, path: &str) -> bool {
    let m = method.trim().to_ascii_uppercase();
    match (m.as_str(), path) {
        ("GET", "/api/desktop/status") => true,
        ("GET", "/api/desktop/windows") => true,
        ("POST", "/api/desktop/windows") => true,
        ("POST", "/api/desktop/snapshot") => true,
        ("POST", "/api/desktop/read_text") => true,
        ("POST", "/api/desktop/screenshot") => true,
        ("GET", p) if p.starts_with("/api/desktop/captures/") && p.len() > "/api/desktop/captures/".len() => true,
        _ => false,
    }
}

static PROTECTED_HWNDS: OnceLock<Mutex<HashSet<isize>>> = OnceLock::new();

fn protected_hwnd_set() -> &'static Mutex<HashSet<isize>> {
    PROTECTED_HWNDS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Registers an application window HWND (e.g. Orlo Tauri main window) as strictly
/// off-limits to desktop enumeration, binding, capture, and mouse/keyboard injection.
pub fn register_protected_hwnd(hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    if let Ok(mut set) = protected_hwnd_set().lock() {
        set.insert(hwnd);
    }
}

pub fn is_protected_hwnd(hwnd: isize) -> bool {
    if hwnd == 0 {
        return false;
    }
    protected_hwnd_set()
        .lock()
        .map(|s| s.contains(&hwnd))
        .unwrap_or(false)
}

/// Hard-blocks OS security/credential prompts and password managers from desktop binding/input.
pub fn is_blocked_desktop_process(exe_name: &str, class_name: &str) -> bool {
    let bare = Path::new(exe_name.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(exe_name.trim())
        .to_ascii_lowercase();
    const BLOCKED_EXES: &[&str] = &[
        "consent.exe",
        "credentialuibroker.exe",
        "logonui.exe",
        "lsass.exe",
        "csrss.exe",
        "winlogon.exe",
        "1password.exe",
        "bitwarden.exe",
        "keepass.exe",
        "keepassxc.exe",
        "enpass.exe",
        "orlo-desktop.exe",
        "wf.exe",
    ];
    if BLOCKED_EXES.contains(&bare.as_str()) {
        return true;
    }
    let cls = class_name.trim().to_ascii_lowercase();
    cls == "credential dialog xaml host"
}

const DEFAULT_HIGH_RISK_PHRASES: &[&str] = &[
    "mass erase",
    "chip erase",
    "full erase",
    "erase all",
    "erase flash",
    "readout protection",
    "rdp level",
    "lock chip",
    "lock device",
    "security bits",
    "format disk",
    "format flash",
    "delete project",
    "uninstall",
    "place order",
    "pay now",
    "checkout",
    "全片擦除",
    "擦除",
    "读保护",
    "锁死",
    "格式化",
    "卸载",
    "删除工程",
    "提交订单",
    "立即支付",
    "确认付款",
];

const BENIGN_FORMAT_PHRASES: &[&str] = &[
    "format document",
    "format code",
    "format selection",
    "text format",
    "output format",
    "date format",
    "number format",
    "file format",
];

fn contains_ascii_word(haystack: &str, word: &str) -> bool {
    let bytes = haystack.as_bytes();
    let wb = word.as_bytes();
    if wb.is_empty() || bytes.len() < wb.len() {
        return false;
    }
    let mut i = 0;
    while i + wb.len() <= bytes.len() {
        if &bytes[i..i + wb.len()] == wb {
            let left_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let right_ok =
                i + wb.len() == bytes.len() || !bytes[i + wb.len()].is_ascii_alphanumeric();
            if left_ok && right_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn split_camel_and_sep_lowercase(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    let mut prev_lower_or_digit = false;
    for ch in raw.chars() {
        if matches!(ch, '_' | '-' | '.' | '/' | ':') {
            out.push(' ');
            prev_lower_or_digit = false;
            continue;
        }
        if ch.is_ascii_uppercase() && prev_lower_or_digit {
            out.push(' ');
        }
        for lc in ch.to_lowercase() {
            out.push(lc);
        }
        prev_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
    }
    out
}

/// Checks whether a UI control label or automation ID matches a generic high-risk destructive
/// action or user-configured high-risk keyword.
pub fn detect_high_risk_keyword(
    label: &str,
    automation_id: Option<&str>,
    extra_keywords: &[String],
) -> Option<String> {
    let combined = match automation_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(aid) => format!("{} {}", label.trim(), aid),
        None => label.trim().to_string(),
    };
    let low = split_camel_and_sep_lowercase(&combined);
    if low.trim().is_empty() {
        return None;
    }

    for extra in extra_keywords {
        let kw = extra.trim().to_ascii_lowercase();
        if kw.len() >= 2 && low.contains(&kw) {
            return Some(extra.trim().to_string());
        }
    }

    let has_benign_format = BENIGN_FORMAT_PHRASES.iter().any(|p| low.contains(p));
    for &phrase in DEFAULT_HIGH_RISK_PHRASES {
        if has_benign_format && phrase.contains("format") {
            continue;
        }
        if low.contains(phrase) {
            return Some(phrase.to_string());
        }
    }
    if contains_ascii_word(&low, "erase") {
        return Some("erase".to_string());
    }
    if !has_benign_format && contains_ascii_word(&low, "format") && low.trim() == "format" {
        return Some("format".to_string());
    }
    None
}

/// Loads user-extended high-risk keywords from `tools.computer-use.high_risk_keywords`
/// (merged from `registry/tools.json` + `registry/local.overrides.json`).
pub fn load_extra_high_risk_keywords(data_dir: &Path) -> Vec<String> {
    let tools = crate::mcp::load_tools_merged(data_dir);
    tools
        .get("computer-use")
        .and_then(|v| v.get("high_risk_keywords"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

/// Inspects a `orlo_desktop_act` MCP tool argument object to determine whether the Supervisor
/// permission layer must escalate to human approval (blocking silent auto-approval).
pub fn input_contains_high_risk_hint(raw_input: &Value) -> Option<String> {
    let obj = raw_input.as_object()?;
    if obj.get("confirm_high_risk").and_then(|v| v.as_bool()) == Some(true) {
        return Some("confirm_high_risk=true".to_string());
    }
    for key in ["target_label", "text", "key"] {
        if let Some(s) = obj.get(key).and_then(|v| v.as_str()) {
            if let Some(hit) = detect_high_risk_keyword(s, None, &[]) {
                return Some(hit);
            }
        }
    }
    if let Some(steps) = obj.get("actions").and_then(|v| v.as_array()) {
        for step in steps {
            if let Some(sobj) = step.as_object() {
                for key in ["target_label", "text", "key"] {
                    if let Some(s) = sobj.get(key).and_then(|v| v.as_str()) {
                        if let Some(hit) = detect_high_risk_keyword(s, None, &[]) {
                            return Some(hit);
                        }
                    }
                }
            }
        }
    }
    None
}

/// Converts a physical screen rectangle `[x, y, w, h]` into normalized `[0..1000]` coordinates
/// relative to `win_rect_phys = [wx, wy, ww, wh]`, returning `(rect_norm, center_norm)`.
pub fn phys_rect_to_norm(rect_phys: [i32; 4], win_rect_phys: [i32; 4]) -> ([i32; 4], [i32; 2]) {
    let [wx, wy, ww, wh] = win_rect_phys;
    let ww = ww.max(1) as i64;
    let wh = wh.max(1) as i64;
    let x1 = (((rect_phys[0] as i64 - wx as i64) * NORM_MAX as i64) / ww).clamp(0, NORM_MAX as i64);
    let y1 = (((rect_phys[1] as i64 - wy as i64) * NORM_MAX as i64) / wh).clamp(0, NORM_MAX as i64);
    let x2 = ((((rect_phys[0] as i64 + rect_phys[2].max(0) as i64) - wx as i64) * NORM_MAX as i64) / ww)
        .clamp(x1, NORM_MAX as i64);
    let y2 = ((((rect_phys[1] as i64 + rect_phys[3].max(0) as i64) - wy as i64) * NORM_MAX as i64) / wh)
        .clamp(y1, NORM_MAX as i64);
    let nx = x1 as i32;
    let ny = y1 as i32;
    let nw = (x2 - x1) as i32;
    let nh = (y2 - y1) as i32;
    let cx = ((x1 + x2) / 2) as i32;
    let cy = ((y1 + y2) / 2) as i32;
    ([nx, ny, nw, nh], [cx, cy])
}

/// Converts a normalized `[0..1000]` window-relative coordinate into physical virtual-screen pixels.
/// Works seamlessly across negative secondary-monitor coordinates and mixed DPI monitors.
pub fn norm_point_to_phys(nx: f64, ny: f64, win_rect_phys: [i32; 4]) -> (i32, i32) {
    let [wx, wy, ww, wh] = win_rect_phys;
    let fx = (nx.clamp(0.0, NORM_MAX as f64)) / NORM_MAX as f64;
    let fy = (ny.clamp(0.0, NORM_MAX as f64)) / NORM_MAX as f64;
    let px = wx + ((ww.saturating_sub(1).max(0) as f64) * fx).round() as i32;
    let py = wy + ((wh.saturating_sub(1).max(0) as f64) * fy).round() as i32;
    (px, py)
}

/// Validates and clamps a normalized crop rectangle `[nx, ny, nw, nh]` in `0..=1000`.
pub fn validate_crop_norm(crop: [i32; 4]) -> Result<[i32; 4], String> {
    let [x, y, w, h] = crop;
    if x < 0 || x >= NORM_MAX || y < 0 || y >= NORM_MAX {
        return Err(format!(
            "invalid_input: crop_norm origin ({}, {}) must be in [0, 999]",
            x, y
        ));
    }
    if w < 10 || h < 10 {
        return Err(format!(
            "invalid_input: crop_norm size ({}x{}) must be at least 10x10",
            w, h
        ));
    }
    let cw = w.min(NORM_MAX - x);
    let ch = h.min(NORM_MAX - y);
    if cw < 10 || ch < 10 {
        return Err("invalid_input: clamped crop_norm region is smaller than 10x10".to_string());
    }
    Ok([x, y, cw, ch])
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DesktopWindowInfo {
    pub window_id: String,
    pub hwnd: isize,
    pub pid: u32,
    pub process_name: String,
    pub class_name: String,
    pub title: String,
    pub rect_phys: [i32; 4],
    pub dpi: u32,
    pub is_minimized: bool,
    pub is_foreground: bool,
    pub is_bound: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DesktopDialogInfo {
    pub hwnd: isize,
    pub title: String,
    pub class_name: String,
    pub rect_norm: [i32; 4],
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DesktopBindReq {
    #[serde(default)]
    pub window_id: Option<String>,
    #[serde(default)]
    pub hwnd: Option<isize>,
    #[serde(default)]
    pub title_contains: Option<String>,
    #[serde(default)]
    pub process_name: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DesktopSnapshotReq {
    #[serde(default)]
    pub window_id: Option<String>,
    #[serde(default)]
    pub max_nodes: Option<usize>,
    #[serde(default)]
    pub som: Option<bool>,
    #[serde(default)]
    pub grid: Option<bool>,
    #[serde(default)]
    pub include_offscreen: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DesktopUiNode {
    pub ref_id: String,
    pub role: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    pub enabled: bool,
    pub is_password: bool,
    #[serde(default)]
    pub in_dialog: bool,
    pub rect_norm: [i32; 4],
    pub center_norm: [i32; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub high_risk: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DesktopReadTextReq {
    #[serde(default, alias = "targetRef")]
    pub target_ref: Option<String>,
    #[serde(default, alias = "automationId")]
    pub automation_id: Option<String>,
    #[serde(default, alias = "className")]
    pub class_name: Option<String>,
    #[serde(default, alias = "tailLines")]
    pub tail_lines: Option<usize>,
    #[serde(default, alias = "maxChars")]
    pub max_chars: Option<usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DesktopActStep {
    #[serde(default)]
    pub action: String,
    #[serde(default, alias = "targetRef")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default, alias = "toX")]
    pub to_x: Option<f64>,
    #[serde(default, alias = "toY")]
    pub to_y: Option<f64>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default, alias = "deltaY")]
    pub delta_y: Option<i32>,
    #[serde(default, alias = "clearFirst")]
    pub clear_first: Option<bool>,
    #[serde(default, alias = "preferBackground")]
    pub prefer_background: Option<bool>,
    #[serde(default, alias = "timeoutMs")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DesktopActReq {
    #[serde(default)]
    pub window_id: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default, alias = "targetRef")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default, alias = "toX")]
    pub to_x: Option<f64>,
    #[serde(default, alias = "toY")]
    pub to_y: Option<f64>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default, alias = "deltaY")]
    pub delta_y: Option<i32>,
    #[serde(default, alias = "clearFirst")]
    pub clear_first: Option<bool>,
    #[serde(default, alias = "preferBackground")]
    pub prefer_background: Option<bool>,
    #[serde(default, alias = "timeoutMs")]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub actions: Option<Vec<DesktopActStep>>,
    #[serde(default, alias = "snapshotAfter")]
    pub snapshot_after: Option<bool>,
    #[serde(default, alias = "confirmHighRisk")]
    pub confirm_high_risk: Option<bool>,
    #[serde(default, alias = "delayMs")]
    pub delay_ms: Option<u64>,
}

impl DesktopActReq {
    pub fn normalized_steps(&self) -> Result<Vec<DesktopActStep>, String> {
        if let Some(arr) = &self.actions {
            if arr.is_empty() {
                return Err("invalid_input: actions array must not be empty".to_string());
            }
            if arr.len() > 32 {
                return Err("invalid_input: actions batch exceeds maximum of 32 steps".to_string());
            }
            return Ok(arr.clone());
        }
        let act = self.action.as_deref().unwrap_or("").trim();
        if act.is_empty() {
            return Err("invalid_input: action or non-empty actions array is required".to_string());
        }
        Ok(vec![DesktopActStep {
            action: act.to_string(),
            target_ref: self.target_ref.clone(),
            x: self.x,
            y: self.y,
            to_x: self.to_x,
            to_y: self.to_y,
            text: self.text.clone(),
            key: self.key.clone(),
            delta_y: self.delta_y,
            clear_first: self.clear_first,
            prefer_background: self.prefer_background,
            timeout_ms: self.timeout_ms,
        }])
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DesktopScreenshotReq {
    #[serde(default)]
    pub window_id: Option<String>,
    #[serde(default, alias = "cropNorm")]
    pub crop_norm: Option<[i32; 4]>,
    #[serde(default, alias = "maxDim")]
    pub max_dim: Option<u32>,
    #[serde(default)]
    pub som: Option<bool>,
    #[serde(default)]
    pub grid: Option<bool>,
    #[serde(default, alias = "showLastAction")]
    pub show_last_action: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopErrorCode {
    WindowNotBound,
    WindowNotFound,
    ElementNotFound,
    ForbiddenTarget,
    HighRiskConfirmationRequired,
    EmergencyStopped,
    InvalidInput,
    Timeout,
    Unsupported,
    DesktopError,
}

impl DesktopErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WindowNotBound => "window_not_bound",
            Self::WindowNotFound => "window_not_found",
            Self::ElementNotFound => "element_not_found",
            Self::ForbiddenTarget => "forbidden_target",
            Self::HighRiskConfirmationRequired => "high_risk_confirmation_required",
            Self::EmergencyStopped => "emergency_stopped",
            Self::InvalidInput => "invalid_input",
            Self::Timeout => "timeout",
            Self::Unsupported => "unsupported",
            Self::DesktopError => "desktop_error",
        }
    }

    pub fn http_status(self) -> u16 {
        match self {
            Self::WindowNotBound
            | Self::HighRiskConfirmationRequired
            | Self::EmergencyStopped => 409,
            Self::WindowNotFound | Self::ElementNotFound => 404,
            Self::ForbiddenTarget => 403,
            Self::InvalidInput => 400,
            Self::Timeout => 504,
            Self::Unsupported => 503,
            Self::DesktopError => 500,
        }
    }

    pub fn from_code(s: &str) -> Option<Self> {
        match s.trim() {
            "window_not_bound" => Some(Self::WindowNotBound),
            "window_not_found" => Some(Self::WindowNotFound),
            "element_not_found" => Some(Self::ElementNotFound),
            "forbidden_target" => Some(Self::ForbiddenTarget),
            "high_risk_confirmation_required" => Some(Self::HighRiskConfirmationRequired),
            "emergency_stopped" => Some(Self::EmergencyStopped),
            "invalid_input" => Some(Self::InvalidInput),
            "timeout" => Some(Self::Timeout),
            "unsupported" => Some(Self::Unsupported),
            "desktop_error" => Some(Self::DesktopError),
            _ => None,
        }
    }

    pub fn err(self, msg: impl std::fmt::Display) -> String {
        format!("{}: {}", self.as_str(), msg)
    }
}

pub fn split_desktop_error_code(raw: &str) -> Option<(DesktopErrorCode, &str)> {
    let (prefix, rest) = raw.split_once(':')?;
    let code = DesktopErrorCode::from_code(prefix)?;
    Some((code, rest.trim()))
}

pub fn classify_desktop_error(raw: &str) -> (DesktopErrorCode, &str) {
    split_desktop_error_code(raw).unwrap_or((DesktopErrorCode::DesktopError, raw))
}

/// Core host abstraction for desktop automation (implemented by `Win32DesktopHost` on Windows
/// and `MockDesktopHost` in automated tests).
pub trait DesktopUseHost: Send + Sync {
    fn status(&self) -> Result<Value, String>;
    fn list_windows(&self, include_minimized: bool) -> Result<Value, String>;
    fn bind_window(&self, req: DesktopBindReq) -> Result<Value, String>;
    fn unbind_window(&self) -> Result<Value, String>;
    fn set_emergency_stop(&self, stopped: bool) -> Result<Value, String>;
    fn snapshot(&self, req: DesktopSnapshotReq) -> Result<Value, String>;
    fn read_text(&self, req: DesktopReadTextReq) -> Result<Value, String>;
    fn act(&self, req: DesktopActReq) -> Result<Value, String>;
    fn screenshot(&self, req: DesktopScreenshotReq) -> Result<Value, String>;
}

// ============================================================================
// Pure-Rust RGBA Cropping, Downscaling, SoM / Grid / Crosshair Overlay & PNG
// ============================================================================

#[derive(Debug, Clone)]
pub struct CaptureRenderOptions<'a> {
    pub crop_norm: Option<[i32; 4]>,
    pub max_dim: u32,
    pub som_nodes: Option<&'a [DesktopUiNode]>,
    pub highlight_ref: Option<&'a str>,
    pub grid: bool,
    pub last_action_norm: Option<[i32; 2]>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CaptureSavedInfo {
    pub filename: String,
    pub preview_url: String,
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
    pub crop_norm: Option<[i32; 4]>,
}

/// Compact 5x7 monochrome bitmap glyphs for `@`, `u`, `0`..`9`, `-`, `.`.
fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch {
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        '3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        '6' => [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
        '@' => [0b01110, 0b10001, 0b10111, 0b10101, 0b10110, 0b10000, 0b01110],
        'u' | 'U' => [0b00000, 0b00000, 0b10001, 0b10001, 0b10001, 0b10011, 0b01101],
        '-' => [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
        '.' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
        _ => [0b00000; 7],
    }
}

fn blend_px(buf: &mut [u8], w: u32, h: u32, x: i32, y: i32, rgba: [u8; 4]) {
    if x < 0 || y < 0 || x >= w as i32 || y >= h as i32 {
        return;
    }
    let idx = ((y as u32 * w + x as u32) * 4) as usize;
    let a = rgba[3] as u32;
    if a == 255 {
        buf[idx] = rgba[0];
        buf[idx + 1] = rgba[1];
        buf[idx + 2] = rgba[2];
        buf[idx + 3] = 255;
    } else if a > 0 {
        let inv = 255 - a;
        buf[idx] = ((rgba[0] as u32 * a + buf[idx] as u32 * inv) / 255) as u8;
        buf[idx + 1] = ((rgba[1] as u32 * a + buf[idx + 1] as u32 * inv) / 255) as u8;
        buf[idx + 2] = ((rgba[2] as u32 * a + buf[idx + 2] as u32 * inv) / 255) as u8;
        buf[idx + 3] = 255;
    }
}

fn fill_rect(buf: &mut [u8], w: u32, h: u32, x: i32, y: i32, rw: i32, rh: i32, rgba: [u8; 4]) {
    let x0 = x.max(0);
    let y0 = y.max(0);
    let x1 = (x + rw).min(w as i32);
    let y1 = (y + rh).min(h as i32);
    for py in y0..y1 {
        for px in x0..x1 {
            blend_px(buf, w, h, px, py, rgba);
        }
    }
}

fn stroke_rect(
    buf: &mut [u8],
    w: u32,
    h: u32,
    x: i32,
    y: i32,
    rw: i32,
    rh: i32,
    thickness: i32,
    rgba: [u8; 4],
) {
    if rw <= 0 || rh <= 0 {
        return;
    }
    let t = thickness.max(1);
    fill_rect(buf, w, h, x, y, rw, t, rgba);
    fill_rect(buf, w, h, x, y + rh - t, rw, t, rgba);
    fill_rect(buf, w, h, x, y, t, rh, rgba);
    fill_rect(buf, w, h, x + rw - t, y, t, rh, rgba);
}

fn draw_text_pill(
    buf: &mut [u8],
    w: u32,
    h: u32,
    x: i32,
    y: i32,
    text: &str,
    bg: [u8; 4],
    fg: [u8; 4],
) {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return;
    }
    let pad_x = 3;
    let pad_y = 2;
    let pill_w = (chars.len() as i32) * 6 - 1 + pad_x * 2;
    let pill_h = 7 + pad_y * 2;
    let clamped_x = x.clamp(0, (w as i32 - pill_w).max(0));
    let clamped_y = y.clamp(0, (h as i32 - pill_h).max(0));
    fill_rect(buf, w, h, clamped_x, clamped_y, pill_w, pill_h, bg);
    for (ci, ch) in chars.iter().enumerate() {
        let rows = glyph_5x7(*ch);
        let gx = clamped_x + pad_x + (ci as i32) * 6;
        for (ry, bits) in rows.iter().enumerate() {
            for rx in 0..5 {
                if (bits >> (4 - rx)) & 1 != 0 {
                    blend_px(buf, w, h, gx + rx, clamped_y + pad_y + ry as i32, fg);
                }
            }
        }
    }
}

fn draw_crosshair(buf: &mut [u8], w: u32, h: u32, cx: i32, cy: i32) {
    let red = [239, 68, 68, 240];
    let white = [255, 255, 255, 235];
    // Outer ring (radius ~9)
    for dy in -10..=10 {
        for dx in -10..=10 {
            let d2 = dx * dx + dy * dy;
            if (64..=100).contains(&d2) {
                blend_px(buf, w, h, cx + dx, cy + dy, red);
            } else if (49..64).contains(&d2) {
                blend_px(buf, w, h, cx + dx, cy + dy, white);
            }
        }
    }
    // Cross lines
    fill_rect(buf, w, h, cx - 14, cy - 1, 29, 3, white);
    fill_rect(buf, w, h, cx - 1, cy - 14, 3, 29, white);
    fill_rect(buf, w, h, cx - 13, cy, 27, 1, red);
    fill_rect(buf, w, h, cx, cy - 13, 1, 27, red);
}

fn downscale_rgba_bilinear(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
) -> Vec<u8> {
    if src_w == dst_w && src_h == dst_h {
        return src.to_vec();
    }
    let mut dst = vec![0u8; (dst_w * dst_h * 4) as usize];
    let sx_scale = src_w as f64 / dst_w as f64;
    let sy_scale = src_h as f64 / dst_h as f64;
    for dy in 0..dst_h {
        let fy = (dy as f64 + 0.5) * sy_scale - 0.5;
        let y0 = (fy.floor() as i64).clamp(0, src_h as i64 - 1) as u32;
        let y1 = (y0 + 1).min(src_h - 1);
        let wy = (fy - y0 as f64).clamp(0.0, 1.0);
        for dx in 0..dst_w {
            let fx = (dx as f64 + 0.5) * sx_scale - 0.5;
            let x0 = (fx.floor() as i64).clamp(0, src_w as i64 - 1) as u32;
            let x1 = (x0 + 1).min(src_w - 1);
            let wx = (fx - x0 as f64).clamp(0.0, 1.0);

            let i00 = ((y0 * src_w + x0) * 4) as usize;
            let i10 = ((y0 * src_w + x1) * 4) as usize;
            let i01 = ((y1 * src_w + x0) * 4) as usize;
            let i11 = ((y1 * src_w + x1) * 4) as usize;
            let out_i = ((dy * dst_w + dx) * 4) as usize;

            for c in 0..3 {
                let top = src[i00 + c] as f64 * (1.0 - wx) + src[i10 + c] as f64 * wx;
                let bot = src[i01 + c] as f64 * (1.0 - wx) + src[i11 + c] as f64 * wx;
                dst[out_i + c] = (top * (1.0 - wy) + bot * wy).round().clamp(0.0, 255.0) as u8;
            }
            dst[out_i + 3] = 255;
        }
    }
    dst
}

/// Crops, downscales, draws optional normalized grid / SoM boxes / last-action crosshair,
/// encodes PNG into `data_dir/runs/desktop_captures/`, and enforces capture directory quotas.
pub fn render_desktop_capture_png(
    data_dir: &Path,
    src_rgba: &[u8],
    src_w: u32,
    src_h: u32,
    opts: CaptureRenderOptions<'_>,
) -> Result<CaptureSavedInfo, String> {
    if src_w == 0 || src_h == 0 || src_rgba.len() < (src_w * src_h * 4) as usize {
        return Err(DesktopErrorCode::DesktopError.err("invalid RGBA source buffer"));
    }

    let crop = match opts.crop_norm {
        Some(c) => Some(validate_crop_norm(c)?),
        None => None,
    };

    let (crop_x, crop_y, crop_w, crop_h, norm_origin_x, norm_origin_y, norm_span_w, norm_span_h) =
        if let Some([nx, ny, nw, nh]) = crop {
            let cx = ((nx as u64 * src_w as u64) / NORM_MAX as u64) as u32;
            let cy = ((ny as u64 * src_h as u64) / NORM_MAX as u64) as u32;
            let cw = (((nw as u64 * src_w as u64) / NORM_MAX as u64) as u32)
                .max(1)
                .min(src_w.saturating_sub(cx).max(1));
            let ch = (((nh as u64 * src_h as u64) / NORM_MAX as u64) as u32)
                .max(1)
                .min(src_h.saturating_sub(cy).max(1));
            (cx, cy, cw, ch, nx as f64, ny as f64, nw as f64, nh as f64)
        } else {
            (0, 0, src_w, src_h, 0.0, 0.0, NORM_MAX as f64, NORM_MAX as f64)
        };

    // Extract crop buffer
    let cropped = if crop_x == 0 && crop_y == 0 && crop_w == src_w && crop_h == src_h {
        src_rgba[..(src_w * src_h * 4) as usize].to_vec()
    } else {
        let mut out = vec![0u8; (crop_w * crop_h * 4) as usize];
        for row in 0..crop_h {
            let src_start = (((crop_y + row) * src_w + crop_x) * 4) as usize;
            let dst_start = (row * crop_w * 4) as usize;
            let len = (crop_w * 4) as usize;
            out[dst_start..dst_start + len].copy_from_slice(&src_rgba[src_start..src_start + len]);
        }
        out
    };

    let max_dim = opts.max_dim.clamp(320, 2560);
    let (dst_w, dst_h) = if crop_w > max_dim || crop_h > max_dim {
        if crop_w >= crop_h {
            let dh = ((crop_h as u64 * max_dim as u64) / crop_w as u64).max(1) as u32;
            (max_dim, dh)
        } else {
            let dw = ((crop_w as u64 * max_dim as u64) / crop_h as u64).max(1) as u32;
            (dw, max_dim)
        }
    } else {
        (crop_w, crop_h)
    };

    let mut canvas = downscale_rgba_bilinear(&cropped, crop_w, crop_h, dst_w, dst_h);

    let map_norm_to_canvas = |nx: f64, ny: f64| -> (i32, i32) {
        let px = (((nx - norm_origin_x) / norm_span_w) * (dst_w as f64)).round() as i32;
        let py = (((ny - norm_origin_y) / norm_span_h) * (dst_h as f64)).round() as i32;
        (px, py)
    };

    // 1. Optional 0..1000 coordinate grid
    if opts.grid {
        let grid_step = if norm_span_w <= 350.0 { 50 } else { 100 };
        let line_color = [56, 189, 248, 92];
        let pill_bg = [15, 23, 42, 210];
        let pill_fg = [226, 232, 240, 255];
        let start_x = ((norm_origin_x as i32 / grid_step) + 1) * grid_step;
        let end_x = (norm_origin_x + norm_span_w) as i32;
        let mut gx = start_x;
        while gx < end_x {
            let (px, _) = map_norm_to_canvas(gx as f64, norm_origin_y);
            fill_rect(&mut canvas, dst_w, dst_h, px, 0, 1, dst_h as i32, line_color);
            draw_text_pill(&mut canvas, dst_w, dst_h, px - 10, 2, &gx.to_string(), pill_bg, pill_fg);
            gx += grid_step;
        }
        let start_y = ((norm_origin_y as i32 / grid_step) + 1) * grid_step;
        let end_y = (norm_origin_y + norm_span_h) as i32;
        let mut gy = start_y;
        while gy < end_y {
            let (_, py) = map_norm_to_canvas(norm_origin_x, gy as f64);
            fill_rect(&mut canvas, dst_w, dst_h, 0, py, dst_w as i32, 1, line_color);
            draw_text_pill(&mut canvas, dst_w, dst_h, 2, py - 5, &gy.to_string(), pill_bg, pill_fg);
            gy += grid_step;
        }
    }

    // 2. Optional SoM bounding boxes & @uN badges
    if let Some(nodes) = opts.som_nodes {
        for node in nodes.iter().take(120) {
            let [nx, ny, nw, nh] = node.rect_norm;
            if nw <= 0 || nh <= 0 {
                continue;
            }
            if (nx + nw) as f64 <= norm_origin_x
                || nx as f64 >= norm_origin_x + norm_span_w
                || (ny + nh) as f64 <= norm_origin_y
                || ny as f64 >= norm_origin_y + norm_span_h
            {
                continue;
            }
            let (x0, y0) = map_norm_to_canvas(nx as f64, ny as f64);
            let (x1, y1) = map_norm_to_canvas((nx + nw) as f64, (ny + nh) as f64);
            let rw = (x1 - x0).max(2);
            let rh = (y1 - y0).max(2);
            let is_hl = opts.highlight_ref == Some(node.ref_id.as_str());
            let (stroke_rgba, pill_bg) = if is_hl || node.high_risk.is_some() {
                ([239, 68, 68, 240], [185, 28, 28, 235])
            } else if node.in_dialog {
                ([245, 158, 11, 235], [146, 64, 14, 230])
            } else {
                ([37, 99, 235, 225], [15, 23, 42, 225])
            };
            stroke_rect(
                &mut canvas,
                dst_w,
                dst_h,
                x0,
                y0,
                rw,
                rh,
                if is_hl { 3 } else { 2 },
                stroke_rgba,
            );
            draw_text_pill(
                &mut canvas,
                dst_w,
                dst_h,
                x0,
                (y0 - 11).max(0),
                &node.ref_id,
                pill_bg,
                [255, 255, 255, 255],
            );
        }
    }

    // 3. Optional last-action red crosshair
    if let Some([lx, ly]) = opts.last_action_norm {
        if (lx as f64) >= norm_origin_x
            && (lx as f64) <= norm_origin_x + norm_span_w
            && (ly as f64) >= norm_origin_y
            && (ly as f64) <= norm_origin_y + norm_span_h
        {
            let (cx, cy) = map_norm_to_canvas(lx as f64, ly as f64);
            draw_crosshair(&mut canvas, dst_w, dst_h, cx, cy);
        }
    }

    // 4. Encode PNG to disk under runs/desktop_captures/
    let cap_dir = data_dir.join("runs").join("desktop_captures");
    fs::create_dir_all(&cap_dir)
        .map_err(|e| DesktopErrorCode::DesktopError.err(format!("create capture dir: {}", e)))?;
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let filename = format!("dcap_{}_{}.png", ts_ms, short_id);
    let full_path = cap_dir.join(&filename);

    let mut png_bytes: Vec<u8> = Vec::with_capacity((dst_w * dst_h) as usize);
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, dst_w, dst_h);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| DesktopErrorCode::DesktopError.err(format!("png header: {}", e)))?;
        writer
            .write_image_data(&canvas)
            .map_err(|e| DesktopErrorCode::DesktopError.err(format!("png encode: {}", e)))?;
    }
    fs::write(&full_path, &png_bytes)
        .map_err(|e| DesktopErrorCode::DesktopError.err(format!("write capture png: {}", e)))?;
    prune_capture_dir(&cap_dir, 80);

    Ok(CaptureSavedInfo {
        preview_url: format!("/api/desktop/captures/{}", filename),
        filename,
        width: dst_w,
        height: dst_h,
        bytes: png_bytes.len(),
        crop_norm: crop,
    })
}

// ============================================================================
// Default Host Factory + Unsupported Stub + Deterministic MockDesktopHost
// ============================================================================

/// Creates the platform-native `DesktopUseHost` (`Win32DesktopHost` on Windows).
pub fn default_desktop_host(data_dir: PathBuf) -> Arc<dyn DesktopUseHost> {
    #[cfg(target_os = "windows")]
    {
        Arc::new(win32::Win32DesktopHost::new(data_dir))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = data_dir;
        Arc::new(UnsupportedDesktopHost)
    }
}

#[allow(dead_code)]
pub struct UnsupportedDesktopHost;

impl DesktopUseHost for UnsupportedDesktopHost {
    fn status(&self) -> Result<Value, String> {
        Ok(json!({
            "ok": true,
            "supported": false,
            "engine": "unsupported",
            "platform": std::env::consts::OS,
            "emergency_stopped": false,
            "bound": Value::Null,
        }))
    }
    fn list_windows(&self, _include_minimized: bool) -> Result<Value, String> {
        Err(DesktopErrorCode::Unsupported.err("desktop automation currently requires Windows"))
    }
    fn bind_window(&self, _req: DesktopBindReq) -> Result<Value, String> {
        Err(DesktopErrorCode::Unsupported.err("desktop automation currently requires Windows"))
    }
    fn unbind_window(&self) -> Result<Value, String> {
        Ok(json!({ "ok": true, "bound": Value::Null }))
    }
    fn set_emergency_stop(&self, stopped: bool) -> Result<Value, String> {
        Ok(json!({ "ok": true, "emergency_stopped": stopped }))
    }
    fn snapshot(&self, _req: DesktopSnapshotReq) -> Result<Value, String> {
        Err(DesktopErrorCode::Unsupported.err("desktop automation currently requires Windows"))
    }
    fn read_text(&self, _req: DesktopReadTextReq) -> Result<Value, String> {
        Err(DesktopErrorCode::Unsupported.err("desktop automation currently requires Windows"))
    }
    fn act(&self, _req: DesktopActReq) -> Result<Value, String> {
        Err(DesktopErrorCode::Unsupported.err("desktop automation currently requires Windows"))
    }
    fn screenshot(&self, _req: DesktopScreenshotReq) -> Result<Value, String> {
        Err(DesktopErrorCode::Unsupported.err("desktop automation currently requires Windows"))
    }
}

/// Deterministic in-memory `DesktopUseHost` for unit & Axum server integration tests.
/// Never enumerates or interacts with real OS windows or moves the physical cursor.
pub struct MockDesktopHost {
    data_dir: PathBuf,
    emergency_stopped: AtomicBool,
    state: Mutex<MockDesktopInner>,
}

struct MockDesktopInner {
    bound_hwnd: Option<isize>,
    input_value: String,
    log_text: String,
    last_action_norm: Option<[i32; 2]>,
    action_count: u64,
}

impl MockDesktopHost {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            emergency_stopped: AtomicBool::new(false),
            state: Mutex::new(MockDesktopInner {
                bound_hwnd: None,
                input_value: "firmware_v2.hex".to_string(),
                log_text: "Ready.\nConnected via SWD @ 4MHz\nVerify OK (100%)\n".to_string(),
                last_action_norm: None,
                action_count: 0,
            }),
        }
    }

    fn mock_window(&self, bound: bool) -> DesktopWindowInfo {
        DesktopWindowInfo {
            window_id: "hwnd_9001".to_string(),
            hwnd: 9001,
            pid: 4242,
            process_name: "DeviceProgrammer.exe".to_string(),
            class_name: "Qt5QWindowIcon".to_string(),
            title: "Device Programmer Utility v3.2".to_string(),
            rect_phys: [120, 80, 960, 640],
            dpi: 144,
            is_minimized: false,
            is_foreground: true,
            is_bound: bound,
        }
    }

    fn mock_nodes(&self, inner: &MockDesktopInner) -> Vec<DesktopUiNode> {
        let extra = load_extra_high_risk_keywords(&self.data_dir);
        let mk = |ref_id: &str,
                  role: &str,
                  name: &str,
                  aid: &str,
                  val: Option<String>,
                  is_pwd: bool,
                  rect: [i32; 4]| {
            let cx = rect[0] + rect[2] / 2;
            let cy = rect[1] + rect[3] / 2;
            DesktopUiNode {
                ref_id: ref_id.to_string(),
                role: role.to_string(),
                name: name.to_string(),
                automation_id: Some(aid.to_string()),
                class_name: Some("MockCtrl".to_string()),
                value: if is_pwd {
                    Some("***".to_string())
                } else {
                    val
                },
                enabled: true,
                is_password: is_pwd,
                in_dialog: false,
                rect_norm: rect,
                center_norm: [cx, cy],
                high_risk: detect_high_risk_keyword(name, Some(aid), &extra),
            }
        };
        vec![
            mk(
                "@u1",
                "edit",
                "Firmware Path",
                "editFirmwarePath",
                Some(inner.input_value.clone()),
                false,
                [40, 60, 560, 52],
            ),
            mk(
                "@u2",
                "button",
                "Program & Verify",
                "btnProgram",
                None,
                false,
                [620, 60, 180, 52],
            ),
            mk(
                "@u3",
                "button",
                "Mass Erase",
                "btnMassErase",
                None,
                false,
                [810, 60, 150, 52],
            ),
            mk(
                "@u4",
                "edit",
                "Access Key Password",
                "editPassword",
                Some("super-secret-value".to_string()),
                true,
                [40, 130, 320, 48],
            ),
            mk(
                "@u5",
                "document",
                "Output Log",
                "txtOutputLog",
                Some(inner.log_text.clone()),
                false,
                [40, 220, 920, 720],
            ),
        ]
    }

    fn mock_rgba_frame(w: u32, h: u32) -> Vec<u8> {
        let mut buf = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                buf[i] = 28;
                buf[i + 1] = 34;
                buf[i + 2] = 46;
                buf[i + 3] = 255;
            }
        }
        buf
    }
}

impl DesktopUseHost for MockDesktopHost {
    fn status(&self) -> Result<Value, String> {
        let inner = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
        let bound = inner.bound_hwnd.map(|_| self.mock_window(true));
        Ok(json!({
            "ok": true,
            "supported": true,
            "engine": "mock-desktop",
            "platform": std::env::consts::OS,
            "emergency_stopped": self.emergency_stopped.load(Ordering::SeqCst),
            "bound": bound,
            "last_action_norm": inner.last_action_norm,
            "action_count": inner.action_count,
        }))
    }

    fn list_windows(&self, _include_minimized: bool) -> Result<Value, String> {
        let inner = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
        let win = self.mock_window(inner.bound_hwnd == Some(9001));
        Ok(json!({
            "ok": true,
            "windows": [win],
            "count": 1,
            "emergency_stopped": self.emergency_stopped.load(Ordering::SeqCst),
        }))
    }

    fn bind_window(&self, req: DesktopBindReq) -> Result<Value, String> {
        if let Some(proc_name) = req.process_name.as_deref() {
            if is_blocked_desktop_process(proc_name, "") {
                return Err(DesktopErrorCode::ForbiddenTarget
                    .err(format!("blocked system/security process: {}", proc_name)));
            }
        }
        let mut inner = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
        let target_ok = req.hwnd == Some(9001)
            || req.window_id.as_deref() == Some("hwnd_9001")
            || req
                .title_contains
                .as_deref()
                .map(|t| "device programmer utility v3.2".contains(&t.to_ascii_lowercase()))
                .unwrap_or(false)
            || req
                .process_name
                .as_deref()
                .map(|p| "deviceprogrammer.exe".contains(&p.to_ascii_lowercase()))
                .unwrap_or(false);
        if !target_ok {
            return Err(DesktopErrorCode::WindowNotFound.err("no matching mock window"));
        }
        inner.bound_hwnd = Some(9001);
        Ok(json!({
            "ok": true,
            "bound": self.mock_window(true),
            "emergency_stopped": self.emergency_stopped.load(Ordering::SeqCst),
        }))
    }

    fn unbind_window(&self) -> Result<Value, String> {
        let mut inner = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
        inner.bound_hwnd = None;
        Ok(json!({ "ok": true, "bound": Value::Null }))
    }

    fn set_emergency_stop(&self, stopped: bool) -> Result<Value, String> {
        self.emergency_stopped.store(stopped, Ordering::SeqCst);
        Ok(json!({
            "ok": true,
            "emergency_stopped": stopped,
        }))
    }

    fn snapshot(&self, req: DesktopSnapshotReq) -> Result<Value, String> {
        let inner = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
        if inner.bound_hwnd.is_none() {
            return Err(DesktopErrorCode::WindowNotBound
                .err("no window bound; call orlo_desktop_windows(action='bind') first"));
        }
        let max_nodes = req.max_nodes.unwrap_or(140).clamp(1, 300);
        let nodes: Vec<DesktopUiNode> = self.mock_nodes(&inner).into_iter().take(max_nodes).collect();
        let mut out = json!({
            "ok": true,
            "window": self.mock_window(true),
            "active_dialogs": [],
            "nodes": nodes,
            "node_count": nodes.len(),
            "emergency_stopped": self.emergency_stopped.load(Ordering::SeqCst),
        });
        if req.som == Some(true) || req.grid == Some(true) {
            let rgba = Self::mock_rgba_frame(640, 420);
            let saved = render_desktop_capture_png(
                &self.data_dir,
                &rgba,
                640,
                420,
                CaptureRenderOptions {
                    crop_norm: None,
                    max_dim: 1280,
                    som_nodes: if req.som == Some(true) {
                        Some(&nodes)
                    } else {
                        None
                    },
                    highlight_ref: None,
                    grid: req.grid == Some(true),
                    last_action_norm: inner.last_action_norm,
                },
            )?;
            out["screenshot"] = serde_json::to_value(saved).unwrap_or(Value::Null);
        }
        Ok(out)
    }

    fn read_text(&self, req: DesktopReadTextReq) -> Result<Value, String> {
        let inner = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
        if inner.bound_hwnd.is_none() {
            return Err(DesktopErrorCode::WindowNotBound.err("no window bound"));
        }
        if req.target_ref.as_deref() == Some("@u4") {
            return Err(DesktopErrorCode::ForbiddenTarget
                .err("refusing to read text from password control @u4"));
        }
        let tail_lines = req.tail_lines.unwrap_or(120).clamp(1, 1000);
        let max_chars = req.max_chars.unwrap_or(12000).clamp(100, 32000);
        let lines: Vec<&str> = inner.log_text.lines().collect();
        let slice = if lines.len() > tail_lines {
            &lines[lines.len() - tail_lines..]
        } else {
            &lines[..]
        };
        let text: String = slice.join("\n").chars().take(max_chars).collect();
        Ok(json!({
            "ok": true,
            "target_ref": req.target_ref.unwrap_or_else(|| "@u5".to_string()),
            "line_count": slice.len(),
            "text": text,
        }))
    }

    fn act(&self, req: DesktopActReq) -> Result<Value, String> {
        if self.emergency_stopped.load(Ordering::SeqCst) {
            return Err(DesktopErrorCode::EmergencyStopped
                .err("desktop automation is halted by emergency stop"));
        }
        let steps = req.normalized_steps()?;
        let mut inner = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
        if inner.bound_hwnd.is_none() {
            return Err(DesktopErrorCode::WindowNotBound.err("no window bound"));
        }
        let nodes = self.mock_nodes(&inner);
        let mut results = Vec::new();
        for (idx, step) in steps.iter().enumerate() {
            if let Some(tref) = step.target_ref.as_deref() {
                let node = nodes
                    .iter()
                    .find(|n| n.ref_id == tref)
                    .ok_or_else(|| {
                        DesktopErrorCode::ElementNotFound.err(format!("unknown ref {}", tref))
                    })?;
                if let Some(kw) = &node.high_risk {
                    if req.confirm_high_risk != Some(true) {
                        let rgba = Self::mock_rgba_frame(640, 420);
                        let preview = render_desktop_capture_png(
                            &self.data_dir,
                            &rgba,
                            640,
                            420,
                            CaptureRenderOptions {
                                crop_norm: None,
                                max_dim: 960,
                                som_nodes: Some(&nodes),
                                highlight_ref: Some(&node.ref_id),
                                grid: false,
                                last_action_norm: Some(node.center_norm),
                            },
                        )
                        .ok();
                        return Ok(json!({
                            "ok": false,
                            "code": DesktopErrorCode::HighRiskConfirmationRequired.as_str(),
                            "error": format!("High-risk desktop control '{}' ({}) matched keyword '{}'; explicit confirm_high_risk=true approval is required.", node.name, node.ref_id, kw),
                            "matched_keyword": kw,
                            "failed_step": idx,
                            "target": node,
                            "preview_url": preview.as_ref().map(|p| p.preview_url.clone()),
                        }));
                    }
                }
                inner.last_action_norm = Some(node.center_norm);
                if step.action.eq_ignore_ascii_case("fill") {
                    if let Some(txt) = &step.text {
                        inner.input_value = txt.clone();
                    }
                } else if tref == "@u2" {
                    inner.log_text.push_str("Programming... PASS\n");
                }
            } else if let (Some(x), Some(y)) = (step.x, step.y) {
                inner.last_action_norm = Some([
                    x.round().clamp(0.0, NORM_MAX as f64) as i32,
                    y.round().clamp(0.0, NORM_MAX as f64) as i32,
                ]);
            }
            inner.action_count += 1;
            results.push(json!({
                "step": idx,
                "action": step.action,
                "target_ref": step.target_ref,
                "mode": "mock",
                "ok": true,
            }));
        }
        let fresh_nodes = self.mock_nodes(&inner);
        Ok(json!({
            "ok": true,
            "executed": results.len(),
            "results": results,
            "last_action_norm": inner.last_action_norm,
            "diff": {
                "window_title_changed": false,
                "new_dialogs": [],
                "closed_dialogs": [],
                "node_count_delta": 0,
            },
            "snapshot": if req.snapshot_after != Some(false) {
                json!({
                    "window": self.mock_window(true),
                    "active_dialogs": [],
                    "nodes": fresh_nodes,
                })
            } else {
                Value::Null
            }
        }))
    }

    fn screenshot(&self, req: DesktopScreenshotReq) -> Result<Value, String> {
        let inner = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
        if inner.bound_hwnd.is_none() {
            return Err(DesktopErrorCode::WindowNotBound.err("no window bound"));
        }
        let nodes = self.mock_nodes(&inner);
        let rgba = Self::mock_rgba_frame(960, 640);
        let saved = render_desktop_capture_png(
            &self.data_dir,
            &rgba,
            960,
            640,
            CaptureRenderOptions {
                crop_norm: req.crop_norm,
                max_dim: req.max_dim.unwrap_or(1280),
                som_nodes: if req.som == Some(true) {
                    Some(&nodes)
                } else {
                    None
                },
                highlight_ref: None,
                grid: req.grid == Some(true),
                last_action_norm: if req.show_last_action != Some(false) {
                    inner.last_action_norm
                } else {
                    None
                },
            },
        )?;
        Ok(json!({
            "ok": true,
            "filename": saved.filename,
            "preview_url": saved.preview_url,
            "width": saved.width,
            "height": saved.height,
            "bytes": saved.bytes,
            "crop_norm": saved.crop_norm,
            "window": self.mock_window(true),
            "last_action_norm": inner.last_action_norm,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalized_coords_handle_negative_secondary_monitor_and_crop() {
        // Secondary monitor to the left: x = -1920, y = -200, w = 1200, h = 800
        let win = [-1920, -200, 1200, 800];
        let (rect_norm, center) = phys_rect_to_norm([-1320, 200, 120, 80], win);
        assert_eq!(rect_norm, [500, 500, 100, 100]);
        assert_eq!(center, [550, 550]);

        let (px, py) = norm_point_to_phys(500.0, 500.0, win);
        assert!((px - (-1320)).abs() <= 1, "px={}", px);
        assert!((py - 200).abs() <= 1, "py={}", py);

        assert_eq!(validate_crop_norm([100, 200, 400, 300]).unwrap(), [100, 200, 400, 300]);
        assert_eq!(validate_crop_norm([800, 800, 500, 500]).unwrap(), [800, 800, 200, 200]);
        assert!(validate_crop_norm([1000, 0, 100, 100]).is_err());
        assert!(validate_crop_norm([100, 100, 5, 50]).is_err());
    }

    #[test]
    fn high_risk_classifier_and_blocked_process_guards() {
        assert!(detect_high_risk_keyword("Mass Erase", None, &[]).is_some());
        assert!(detect_high_risk_keyword("全片擦除 (F9)", None, &[]).is_some());
        assert!(detect_high_risk_keyword("Option Bytes 读保护", None, &[]).is_some());
        assert!(detect_high_risk_keyword("Flash", Some("btnChipErase"), &[]).is_some());
        assert!(detect_high_risk_keyword("Custom Danger", None, &["custom danger".into()]).is_some());

        // Benign IDE formatting actions must not false-trigger
        assert!(detect_high_risk_keyword("Format Document", None, &[]).is_none());
        assert!(detect_high_risk_keyword("Output Format", None, &[]).is_none());
        assert!(detect_high_risk_keyword("Build Target (F7)", None, &[]).is_none());

        assert!(is_blocked_desktop_process("C:\\Windows\\System32\\consent.exe", ""));
        assert!(is_blocked_desktop_process("C:\\Program Files\\Orlo\\orlo-desktop.exe", ""));
        assert!(is_blocked_desktop_process("1Password.exe", ""));
        assert!(is_blocked_desktop_process("app.exe", "Credential Dialog Xaml Host"));
        assert!(!is_blocked_desktop_process("UV4.exe", "Afx:00400000:8"));

        register_protected_hwnd(0x55AA);
        assert!(is_protected_hwnd(0x55AA));
        assert!(!is_protected_hwnd(0x1122));
    }

    #[test]
    fn som_grid_crosshair_png_renderer_produces_valid_png() {
        let dir = std::env::temp_dir().join(format!("ade_cu_png_{}", uuid::Uuid::new_v4().simple()));
        let host = MockDesktopHost::new(dir.clone());
        host.bind_window(DesktopBindReq {
            process_name: Some("DeviceProgrammer.exe".to_string()),
            ..Default::default()
        })
        .unwrap();
        let shot = host
            .screenshot(DesktopScreenshotReq {
                crop_norm: Some([50, 50, 500, 400]),
                max_dim: Some(640),
                som: Some(true),
                grid: Some(true),
                show_last_action: Some(true),
                ..Default::default()
            })
            .unwrap();
        let fname = shot["filename"].as_str().unwrap();
        let saved_bytes = fs::read(dir.join("runs").join("desktop_captures").join(fname)).unwrap();
        assert!(saved_bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));
        assert!(shot["width"].as_u64().unwrap() <= 640);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn win32_list_windows_excludes_current_pid() {
        let dir = std::env::temp_dir().join(format!("ade_cu_win_{}", uuid::Uuid::new_v4().simple()));
        let host = default_desktop_host(dir.clone());
        let res = host.list_windows(false).unwrap();
        assert_eq!(res["ok"], json!(true));
        let self_pid = std::process::id() as u64;
        if let Some(arr) = res["windows"].as_array() {
            assert!(
                arr.iter().all(|w| w["pid"].as_u64() != Some(self_pid)),
                "list_windows must never include current process PID"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
