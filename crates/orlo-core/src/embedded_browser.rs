//! Pure-Rust Embedded Browser Host trait, URL/Space/Capture security validators, and PNG/Base64 helpers.
//!
//! Zero Tauri dependency: `orlo-server` and `orlo_browser_*` MCP tools interact solely with the
//! `EmbeddedBrowserHost` trait, while `desktop-tauri` provides the native child WebView2 + COM CDP
//! implementation.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;

pub type BrowserFuture<'a> = Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>>;

/// Ephemeral scoped bearer token prefix granting access strictly to `/api/browser/*`.
pub const BROWSER_RW_TOKEN_PREFIX: &str = "wfb_rw_";

/// Ephemeral scoped bearer token prefix granting read-only access to `/api/browser/*`.
pub const BROWSER_RO_TOKEN_PREFIX: &str = "wfb_ro_";

/// Server-side allowlist for `wfb_ro_*` scoped browser tokens.
/// Handlers for `/api/browser/console`, `/api/browser/network`, and `/api/browser/panel`
/// additionally reject `clear: true` and `visible: false` when the request carries `ReadOnly` scope.
/// Note: `/api/browser/viewport` mutates browser emulation/zoom state and is excluded from read-only scope.
pub fn is_browser_readonly_route_allowed(method: &str, path: &str) -> bool {
    let m = method.trim().to_ascii_uppercase();
    match (m.as_str(), path) {
        ("GET", "/api/browser/status") => true,
        ("GET", p) if p.starts_with("/api/browser/captures/") => true,
        ("POST", "/api/browser/snapshot") => true,
        ("POST", "/api/browser/console") => true,
        ("POST", "/api/browser/network") => true,
        ("POST", "/api/browser/screenshot") => true,
        ("POST", "/api/browser/panel") => true,
        _ => false,
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserOpenTabReq {
    #[serde(default)]
    pub space: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub new_tab: Option<bool>,
    #[serde(default)]
    pub activate: Option<bool>,
    #[serde(default, alias = "show")]
    pub reveal: Option<bool>,
    #[serde(default, alias = "pluginId")]
    pub plugin_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserActStep {
    pub action: String,
    #[serde(default, alias = "targetRef")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default, alias = "deltaY")]
    pub delta_y: Option<f64>,
    #[serde(default, alias = "timeoutMs")]
    pub timeout_ms: Option<u64>,
    #[serde(default, alias = "idleMs")]
    pub idle_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserActReq {
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub action: String,
    #[serde(default, alias = "targetRef")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default, alias = "deltaY")]
    pub delta_y: Option<f64>,
    #[serde(default, alias = "timeoutMs")]
    pub timeout_ms: Option<u64>,
    #[serde(default, alias = "idleMs")]
    pub idle_ms: Option<u64>,
    #[serde(default, alias = "show")]
    pub reveal: Option<bool>,
    #[serde(default, alias = "pluginId")]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub actions: Option<Vec<BrowserActStep>>,
    #[serde(default, alias = "snapshotAfter")]
    pub snapshot_after: Option<bool>,
    #[serde(default, alias = "delayMs")]
    pub delay_ms: Option<u64>,
}

fn default_dpr() -> f64 {
    1.0
}
fn default_zoom() -> f64 {
    1.0
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BrowserViewportConfig {
    /// `"auto"` (follow split-pane slot) or `"fixed"` (CDP virtual resolution).
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default = "default_dpr")]
    pub device_scale_factor: f64,
    #[serde(default)]
    pub mobile: bool,
    #[serde(default = "default_true")]
    pub auto_fit: bool,
    #[serde(default = "default_zoom")]
    pub effective_zoom: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_height: Option<u32>,
}

impl Default for BrowserViewportConfig {
    fn default() -> Self {
        Self {
            mode: "auto".to_string(),
            width: None,
            height: None,
            device_scale_factor: 1.0,
            mobile: false,
            auto_fit: true,
            effective_zoom: 1.0,
            slot_width: None,
            slot_height: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserSetViewportReq {
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default, alias = "deviceScaleFactor")]
    pub device_scale_factor: Option<f64>,
    #[serde(default)]
    pub mobile: Option<bool>,
    #[serde(default, alias = "autoFit")]
    pub auto_fit: Option<bool>,
    #[serde(default)]
    pub reset: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserSnapshotReq {
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub max_chars: Option<usize>,
    #[serde(default, alias = "maxElements")]
    pub max_elements: Option<usize>,
    #[serde(default, alias = "viewportOnly")]
    pub viewport_only: Option<bool>,
    #[serde(default, alias = "includeFrames")]
    pub include_frames: Option<bool>,
    #[serde(default, alias = "includeAxTree")]
    pub include_ax_tree: Option<bool>,
    #[serde(default)]
    pub som: Option<bool>,
}

/// Validates local file path(s) supplied to `orlo_browser_act(action="upload_file")` (`DOM.setFileInputFiles`).
/// Blocks sensitive runtime/secret files and strips Windows `\\?\` verbatim prefixes for Chromium compatibility.
pub fn validate_browser_upload_paths(raw_text: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for line in raw_text.lines() {
        let trimmed = line.trim().trim_matches('"').trim_matches('\'');
        if trimmed.is_empty() {
            continue;
        }
        if out.len() >= 8 {
            return Err("单次最多上传 8 个本地文件".to_string());
        }
        let p = std::path::Path::new(trimmed);
        if !p.exists() || !p.is_file() {
            return Err(format!("待上传的本地文件不存在: {}", trimmed));
        }
        let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let fname = canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let ext = canon
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let blocked_name = fname == ".env"
            || fname.starts_with(".env.")
            || matches!(
                fname.as_str(),
                "runtime.db"
                    | "runtime.db-wal"
                    | "runtime.db-shm"
                    | "memory.db"
                    | "memory.db-wal"
                    | "memory.db-shm"
                    | "local.overrides.json"
                    | "custom_providers.json"
                    | "compute_providers.json"
                    | "cookies"
                    | "cookies-journal"
                    | "login data"
                    | "login data for account"
                    | "web data"
                    | "local state"
                    | "credentials"
                    | "credentials.json"
                    | ".git-credentials"
                    | ".npmrc"
                    | ".pypirc"
                    | ".netrc"
                    | "id_rsa"
                    | "id_ed25519"
                    | "id_ecdsa"
                    | "id_dsa"
            )
            || matches!(ext.as_str(), "pem" | "key" | "pfx" | "p12" | "kdbx" | "ppk");
        let norm_low = canon.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        let blocked_dir = norm_low.contains("/runs/runtime.db")
            || norm_low.contains("/runs/memory.db")
            || norm_low.contains("/runs/browser_profiles/")
            || norm_low.contains("/ebwebview/")
            || norm_low.contains("/.ssh/")
            || norm_low.contains("/.aws/")
            || norm_low.contains("/.gnupg/")
            || norm_low.contains("/.kube/")
            || norm_low.contains("/.azure/")
            || norm_low.contains("/.config/gcloud/")
            || norm_low.contains("/.docker/config.json")
            || norm_low.contains("local.overrides.json")
            || norm_low.contains("custom_providers.json")
            || norm_low.contains("compute_providers.json");
        if blocked_name || blocked_dir {
            return Err(format!("安全护栏已拦截敏感文件上传: {}", fname));
        }
        let mut final_str = canon.to_string_lossy().to_string();
        if let Some(stripped) = final_str.strip_prefix(r"\\?\") {
            final_str = stripped.to_string();
        }
        out.push(final_str);
    }
    if out.is_empty() {
        return Err("upload_file 需要在 text 中提供至少一个本机文件路径".to_string());
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AxInteractiveNode {
    pub role: String,
    pub name: String,
    pub backend_node_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Extracts enabled, non-ignored interactive nodes from a CDP `Accessibility.getFullAXTree` payload.
pub fn parse_cdp_ax_interactive_nodes(ax_tree: &Value, max_nodes: usize) -> Vec<AxInteractiveNode> {
    const ROLES: &[&str] = &[
        "button",
        "link",
        "textbox",
        "searchbox",
        "combobox",
        "listbox",
        "option",
        "menuitem",
        "menuitemcheckbox",
        "menuitemradio",
        "tab",
        "checkbox",
        "radio",
        "switch",
        "slider",
        "spinbutton",
        "treeitem",
    ];
    const INPUT_ROLES: &[&str] = &["textbox", "searchbox", "combobox", "spinbutton", "slider"];
    let Some(nodes) = ax_tree.get("nodes").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for node in nodes {
        if out.len() >= max_nodes {
            break;
        }
        if node.get("ignored").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        let Some(backend_node_id) = node.get("backendDOMNodeId").and_then(|v| v.as_i64()) else {
            continue;
        };
        if backend_node_id <= 0 || !seen.insert(backend_node_id) {
            continue;
        }
        let disabled = node
            .get("properties")
            .and_then(|v| v.as_array())
            .map(|props| {
                props.iter().any(|p| {
                    p.get("name").and_then(|v| v.as_str()) == Some("disabled")
                        && p.get("value")
                            .and_then(|v| v.get("value"))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                })
            })
            .unwrap_or(false);
        if disabled {
            continue;
        }
        let role = node
            .get("role")
            .and_then(|v| v.get("value"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !ROLES.contains(&role.as_str()) {
            continue;
        }
        let name = node
            .get("name")
            .and_then(|v| v.get("value"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(120)
            .collect::<String>();
        if name.is_empty() && !INPUT_ROLES.contains(&role.as_str()) {
            continue;
        }
        let value = node
            .get("value")
            .and_then(|v| v.get("value"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().chars().take(80).collect::<String>())
            .filter(|s| !s.is_empty());
        let description = node
            .get("description")
            .and_then(|v| v.get("value"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().chars().take(120).collect::<String>())
            .filter(|s| !s.is_empty());
        out.push(AxInteractiveNode {
            role,
            name,
            backend_node_id,
            value,
            description,
        });
    }
    out
}

/// Converts an 8-element CDP BoxModel quad `[x1,y1,...,x4,y4]` into `(left, top, width, height)`.
pub fn quad_to_rect(quad: &[f64]) -> Option<(f64, f64, f64, f64)> {
    if quad.len() < 8 || !quad[..8].iter().all(|v| v.is_finite()) {
        return None;
    }
    let xs = [quad[0], quad[2], quad[4], quad[6]];
    let ys = [quad[1], quad[3], quad[5], quad[7]];
    let min_x = xs.iter().copied().fold(f64::INFINITY, f64::min);
    let max_x = xs.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let min_y = ys.iter().copied().fold(f64::INFINITY, f64::min);
    let max_y = ys.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let w = max_x - min_x;
    let h = max_y - min_y;
    if w <= 1.0 || h <= 1.0 {
        return None;
    }
    Some((min_x, min_y, w, h))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserScreenshotReq {
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default, alias = "deviceScaleFactor")]
    pub device_scale_factor: Option<f64>,
    #[serde(default)]
    pub mobile: Option<bool>,
    #[serde(default, alias = "fullPage")]
    pub full_page: Option<bool>,
    #[serde(default)]
    pub som: Option<bool>,
}

pub fn validate_viewport_dims(width: u32, height: u32) -> Result<(u32, u32), String> {
    if !(240..=3840).contains(&width) || !(240..=2160).contains(&height) {
        return Err(format!(
            "视口尺寸 {}x{} 超出允许范围（宽度 240..=3840，高度 240..=2160）",
            width, height
        ));
    }
    Ok((width, height))
}

pub fn validate_device_scale_factor(dpr: f64) -> Result<f64, String> {
    if !dpr.is_finite() || !(0.5..=3.0).contains(&dpr) {
        return Err(format!(
            "device_scale_factor '{}' 无效（允许范围 0.5..=3.0）",
            dpr
        ));
    }
    Ok(dpr)
}

/// Computes an automatic zoom-out factor so fixed-width desktop sites fit horizontally
/// inside a narrower split pane without clipping or requiring horizontal scrolling.
pub fn compute_auto_fit_zoom(slot_css_w: f64, content_scroll_w: f64) -> f64 {
    if !slot_css_w.is_finite()
        || !content_scroll_w.is_finite()
        || slot_css_w <= 0.0
        || content_scroll_w <= slot_css_w + 6.0
    {
        return 1.0;
    }
    ((slot_css_w / content_scroll_w).clamp(0.45, 1.0) * 1000.0).round() / 1000.0
}

/// Computes a scale factor so a fixed virtual viewport fits inside a narrower slot.
pub fn compute_fixed_fit_zoom(slot_css_w: f64, target_w: u32) -> f64 {
    if !slot_css_w.is_finite() || slot_css_w <= 0.0 || target_w == 0 {
        return 1.0;
    }
    let tw = target_w as f64;
    if slot_css_w >= tw {
        return 1.0;
    }
    ((slot_css_w / tw).clamp(0.25, 1.0) * 1000.0).round() / 1000.0
}

/// Plugin-agnostic embedded browser host implemented by the Tauri Desktop runtime and wired into
/// the in-process `orlo-server` `/api/browser/*` HTTP bridge.
pub trait EmbeddedBrowserHost: Send + Sync {
    fn status(&self) -> BrowserFuture<'_>;
    fn open_tab(&self, req: BrowserOpenTabReq) -> BrowserFuture<'_>;
    fn switch_tab(&self, tab_id: &str) -> BrowserFuture<'_>;
    fn close_tab(&self, tab_id: &str) -> BrowserFuture<'_>;
    fn switch_space(&self, space: &str, url: Option<&str>) -> BrowserFuture<'_>;
    fn navigate(&self, tab_id: Option<&str>, url: &str) -> BrowserFuture<'_>;
    fn history(&self, tab_id: Option<&str>, direction: &str) -> BrowserFuture<'_>;
    fn snapshot(&self, req: BrowserSnapshotReq) -> BrowserFuture<'_>;
    fn act(&self, req: BrowserActReq) -> BrowserFuture<'_>;
    fn eval(&self, tab_id: Option<&str>, script: &str) -> BrowserFuture<'_>;
    fn console(&self, tab_id: Option<&str>, clear: bool) -> BrowserFuture<'_>;
    fn network(&self, _tab_id: Option<&str>, _clear: bool) -> BrowserFuture<'_> {
        Box::pin(async {
            Err(BrowserErrorCode::Unsupported.err("当前浏览器宿主暂不支持网络日志抓包"))
        })
    }
    fn set_viewport(&self, req: BrowserSetViewportReq) -> BrowserFuture<'_>;
    fn screenshot(&self, req: BrowserScreenshotReq) -> BrowserFuture<'_>;
    fn set_panel_visibility(&self, visible: bool, tab_id: Option<&str>) -> BrowserFuture<'_>;
    fn set_panel_visibility_for_plugin(
        &self,
        visible: bool,
        tab_id: Option<&str>,
        _plugin_id: Option<&str>,
    ) -> BrowserFuture<'_> {
        self.set_panel_visibility(visible, tab_id)
    }
}

/// Validates and normalizes an embedded browser URL.
///
/// Allowlist policy (fail-closed):
/// - Empty / whitespace -> `"about:blank"`
/// - Exact `"about:blank"` (case-insensitive) -> `"about:blank"`
/// - Explicit `http://` or `https://` URLs with a non-empty host
/// - Bare domains (e.g. `github.com/org/repo`) auto-prefixed with `https://`
/// - Bare loopback hosts (`localhost:3000`, `127.0.0.1:8080`, `[::1]:8080`) auto-prefixed with `http://`
/// - Strictly rejects `file:`, `javascript:`, `data:`, `vbscript:`, `tauri:`, `asset:`, `edge:`, `chrome:`,
///   control characters, and any other scheme.
/// - Every http(s) candidate is re-parsed with the WHATWG `url` parser (same semantics as
///   Chromium/WebView2) and rejected when it carries userinfo or targets a `*.localhost`
///   sub-domain. On Windows Tauri serves its privileged `tauri://` / `ipc://` / `asset://`
///   protocols as `http(s)://{tauri,ipc,asset}.localhost`, which would otherwise let a child
///   browser tab load the Studio origin with full app-command IPC access.
pub fn validate_browser_url(raw: &str) -> Result<String, String> {
    let candidate = normalize_browser_url(raw)?;
    if candidate == "about:blank" {
        return Ok(candidate);
    }
    ensure_safe_http_target(&candidate)?;
    Ok(candidate)
}

/// Same allowlist as [`validate_browser_url`], plus blocks loopback self-navigation to
/// Orlo's own local HTTP server port.
pub fn validate_browser_url_for_server(
    raw: &str,
    blocked_local_port: Option<u16>,
) -> Result<String, String> {
    let candidate = validate_browser_url(raw)?;
    let Some(blocked_port) = blocked_local_port.filter(|&p| p > 0) else {
        return Ok(candidate);
    };
    if candidate == "about:blank" {
        return Ok(candidate);
    }
    let parsed = url::Url::parse(&candidate)
        .map_err(|e| format!("无效的 URL '{}': {}", candidate, e))?;
    if parsed.port_or_known_default() == Some(blocked_port) && is_loopback_host(&parsed) {
        return Err(format!(
            "禁止内置浏览器回环访问宿主服务端口 {}",
            blocked_port
        ));
    }
    Ok(candidate)
}

fn is_loopback_host(parsed: &url::Url) -> bool {
    match parsed.host() {
        Some(url::Host::Domain(d)) => d.trim_end_matches('.').eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback() || ip.to_ipv4_mapped().map(|v4| v4.is_loopback()).unwrap_or(false)
        }
        None => false,
    }
}

fn is_blocked_ipv4(ip: std::net::Ipv4Addr) -> bool {
    ip.octets()[0] == 0 || ip.is_link_local() || ip.is_broadcast() || ip.is_multicast()
}

fn is_blocked_metadata_domain(domain: &str) -> bool {
    matches!(
        domain,
        "metadata.google.internal"
            | "metadata.goog"
            | "metadata.azure.internal"
            | "instance-data"
            | "instance-data.ec2.internal"
    ) || domain.ends_with(".metadata.google.internal")
}

/// Final WHATWG-level host/userinfo/SSRF guard applied to every normalized http(s) URL.
fn ensure_safe_http_target(candidate: &str) -> Result<(), String> {
    let parsed = url::Url::parse(candidate)
        .map_err(|e| format!("无效的 URL '{}': {}", candidate, e))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "禁止访问不安全或受限协议 '{}'（仅允许 http://、https:// 与 about:blank）",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL 不允许携带用户名或密码（user:pass@host）".to_string());
    }
    match parsed.host() {
        None => Err(format!("无效的 URL 主机地址: {}", candidate)),
        Some(url::Host::Domain(domain)) => {
            let d = domain.trim_end_matches('.').to_ascii_lowercase();
            if d.is_empty() {
                return Err(format!("无效的 URL 主机地址: {}", candidate));
            }
            if d.ends_with(".localhost") {
                return Err(format!(
                    "禁止访问内部保留主机 '{}'（*.localhost 为桌面应用私有协议地址）",
                    d
                ));
            }
            if is_blocked_metadata_domain(&d) {
                return Err(format!("禁止访问云元数据保留主机 '{}'", d));
            }
            Ok(())
        }
        Some(url::Host::Ipv4(ip)) => {
            if is_blocked_ipv4(ip) {
                return Err(format!(
                    "禁止访问受限地址 '{}'（未指定/链路本地/元数据/组播/广播地址）",
                    ip
                ));
            }
            Ok(())
        }
        Some(url::Host::Ipv6(ip)) => {
            if ip.is_unspecified() || ip.is_multicast() || (ip.segments()[0] & 0xffc0) == 0xfe80 {
                return Err(format!(
                    "禁止访问受限 IPv6 地址 '{}'（未指定/链路本地/组播地址）",
                    ip
                ));
            }
            if let Some(v4) = ip.to_ipv4_mapped() {
                if is_blocked_ipv4(v4) {
                    return Err(format!(
                        "禁止访问受限 IPv4 映射地址 '{}'（{}）",
                        ip, v4
                    ));
                }
            }
            let segs = ip.segments();
            if segs[0..6] == [0, 0, 0, 0, 0, 0] && !ip.is_loopback() {
                let octs = ip.octets();
                let v4_compat = std::net::Ipv4Addr::new(octs[12], octs[13], octs[14], octs[15]);
                if is_blocked_ipv4(v4_compat) {
                    return Err(format!(
                        "禁止访问受限 IPv4 兼容地址 '{}'（{}）",
                        ip, v4_compat
                    ));
                }
            }
            Ok(())
        }
    }
}

fn normalize_browser_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("about:blank".to_string());
    }
    if trimmed.len() > 4096 {
        return Err("URL 长度超过上限（4096 字符）".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("URL 包含非法控制字符".to_string());
    }
    if trimmed.eq_ignore_ascii_case("about:blank") {
        return Ok("about:blank".to_string());
    }

    let low = trimmed.to_ascii_lowercase();
    if low.starts_with("http://") || low.starts_with("https://") {
        let after_scheme = if low.starts_with("https://") {
            &trimmed[8..]
        } else {
            &trimmed[7..]
        };
        let authority = after_scheme
            .split(['/', '\\', '?', '#'])
            .next()
            .unwrap_or("");
        if authority.is_empty() || authority.chars().any(char::is_whitespace) {
            return Err(format!("无效的 URL 主机地址: {}", trimmed));
        }
        return Ok(trimmed.to_string());
    }

    // Check for bare loopback with port (`localhost:5173`, `127.0.0.1:8765`, `[::1]:8080`)
    let is_bare_loopback = low == "localhost"
        || low.starts_with("localhost:")
        || low.starts_with("localhost/")
        || low == "127.0.0.1"
        || low.starts_with("127.0.0.1:")
        || low.starts_with("127.0.0.1/")
        || low == "[::1]"
        || low.starts_with("[::1]:")
        || low.starts_with("[::1]/");

    if is_bare_loopback {
        if trimmed.chars().any(char::is_whitespace) {
            return Err(format!("无效的 URL: {}", trimmed));
        }
        return Ok(format!("http://{}", trimmed));
    }

    // Check whether an explicit scheme (`scheme:...`) appears before the first `/`, `?`, or `#`
    let head = trimmed.split(['/', '?', '#']).next().unwrap_or("");
    if let Some((before_colon, after_colon)) = head.split_once(':') {
        // Distinguish `host.tld:8080` (contains `.` and numeric port) from forbidden schemes (`file:`, `javascript:`, etc.)
        let is_host_port = before_colon.contains('.')
            && !before_colon.is_empty()
            && !after_colon.is_empty()
            && after_colon.chars().all(|c| c.is_ascii_digit());
        if !is_host_port {
            return Err(format!(
                "禁止访问不安全或受限协议 '{}'（仅允许 http://、https:// 与 about:blank）",
                before_colon
            ));
        }
    }

    if trimmed.chars().any(char::is_whitespace) {
        return Err(format!("URL 不允许包含空白字符: {}", trimmed));
    }
    if head.is_empty() || !head.contains('.') || head.starts_with('.') || head.ends_with('.') {
        return Err(format!(
            "无效的 URL '{}'（请提供完整 http(s):// 地址或有效域名）",
            trimmed
        ));
    }
    Ok(format!("https://{}", trimmed))
}

/// Keeps only the newest `keep` capture PNGs (`cap_*.png`) inside `dir`, deleting older ones.
/// Returns the number of removed files. Never touches non-capture files.
pub fn prune_capture_dir(dir: &std::path::Path, keep: usize) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut caps: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.starts_with("cap_") || !is_valid_capture_filename(&name) {
                return None;
            }
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((meta.modified().unwrap_or(std::time::UNIX_EPOCH), e.path()))
        })
        .collect();
    if caps.len() <= keep {
        return 0;
    }
    caps.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    caps.into_iter()
        .skip(keep)
        .filter(|(_, p)| std::fs::remove_file(p).is_ok())
        .count()
}

/// Validates and normalizes an isolated browser Space identifier (`[a-zA-Z0-9_-]{1,32}`).
/// Empty input defaults to `"default"`. Strictly rejects path separators and traversal tokens.
pub fn sanitize_space_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("default".to_string());
    }
    if trimmed.len() > 32 {
        return Err("空间名长度不能超过 32 个字符".to_string());
    }
    if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') {
        return Err(format!("非法的空间名 '{}'：禁止包含路径字符", trimmed));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(format!(
            "非法的空间名 '{}'：仅允许字母、数字、下划线与连字符",
            trimmed
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates a browser capture PNG filename (`[a-zA-Z0-9_.-]+.png`, no traversal).
pub fn is_valid_capture_filename(name: &str) -> bool {
    let s = name.trim();
    if s.len() < 5 || s.len() > 128 || s.starts_with('.') || s.contains("..") {
        return false;
    }
    if !s.to_ascii_lowercase().ends_with(".png") {
        return false;
    }
    s.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

/// Minimal dependency-free RFC 4648 base64 decoder for CDP `Page.captureScreenshot` payloads.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if bytes.len() % 4 != 0 {
        return Err("Base64 数据长度无效".to_string());
    }

    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let a = val(chunk[0]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
        let c_pad = chunk[2] == b'=';
        let d_pad = chunk[3] == b'=';
        if c_pad && !d_pad {
            return Err("Base64 填充格式非法".to_string());
        }
        out.push((a << 2) | (b >> 4));
        if !c_pad {
            let c = val(chunk[2]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
            out.push((b << 4) | (c >> 2));
            if !d_pad {
                let d = val(chunk[3]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

/// Extracts `(width, height)` from a valid PNG IHDR chunk header.
pub fn parse_png_dimensions(png: &[u8]) -> Option<(u32, u32)> {
    const SIG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
    if png.len() < 24 || png[..8] != SIG || &png[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
    let h = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
    Some((w, h))
}

/// Stable, machine-readable error code convention for `EmbeddedBrowserHost` failures.
///
/// Hosts return `Err(String)` values prefixed with `"<code>: "` (see [`BrowserErrorCode::err`]);
/// the HTTP bridge maps them to status codes via [`classify_browser_error`]. Un-prefixed errors are
/// treated as [`BrowserErrorCode::Internal`] (HTTP 500).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserErrorCode {
    /// Bad request / validation failure (HTTP 400).
    InvalidInput,
    /// Unknown tab id or no open tab (HTTP 404).
    TabNotFound,
    /// Target DOM element could not be resolved (HTTP 404).
    ElementNotFound,
    /// Agent/user supplied script threw inside the page (HTTP 422).
    ScriptError,
    /// Host or page operation timed out (HTTP 504).
    Timeout,
    /// Capability unsupported on this platform/host (HTTP 503).
    Unsupported,
    /// Host/tab/webview not ready yet (HTTP 503).
    NotReady,
    /// Any other failure (HTTP 500).
    Internal,
}

impl BrowserErrorCode {
    pub const ALL: [BrowserErrorCode; 8] = [
        BrowserErrorCode::InvalidInput,
        BrowserErrorCode::TabNotFound,
        BrowserErrorCode::ElementNotFound,
        BrowserErrorCode::ScriptError,
        BrowserErrorCode::Timeout,
        BrowserErrorCode::Unsupported,
        BrowserErrorCode::NotReady,
        BrowserErrorCode::Internal,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            BrowserErrorCode::InvalidInput => "invalid_input",
            BrowserErrorCode::TabNotFound => "tab_not_found",
            BrowserErrorCode::ElementNotFound => "element_not_found",
            BrowserErrorCode::ScriptError => "script_error",
            BrowserErrorCode::Timeout => "timeout",
            BrowserErrorCode::Unsupported => "unsupported",
            BrowserErrorCode::NotReady => "not_ready",
            BrowserErrorCode::Internal => "browser_error",
        }
    }

    pub fn http_status(self) -> u16 {
        match self {
            BrowserErrorCode::InvalidInput => 400,
            BrowserErrorCode::TabNotFound | BrowserErrorCode::ElementNotFound => 404,
            BrowserErrorCode::ScriptError => 422,
            BrowserErrorCode::Timeout => 504,
            BrowserErrorCode::Unsupported | BrowserErrorCode::NotReady => 503,
            BrowserErrorCode::Internal => 500,
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|c| c.as_str() == code)
    }

    /// Formats `"<code>: <msg>"`, leaving already-coded messages untouched (no double prefix).
    pub fn err(self, msg: impl std::fmt::Display) -> String {
        let text = msg.to_string();
        if split_browser_error_code(&text).is_some() {
            text
        } else {
            format!("{}: {}", self.as_str(), text)
        }
    }
}

fn split_browser_error_code(raw: &str) -> Option<(BrowserErrorCode, &str)> {
    let (prefix, rest) = raw.split_once(": ")?;
    let code = BrowserErrorCode::from_code(prefix.trim())?;
    Some((code, rest.trim_start()))
}

/// Splits a host error string into `(code, human_message)`; un-prefixed errors map to `Internal`.
pub fn classify_browser_error(raw: &str) -> (BrowserErrorCode, &str) {
    split_browser_error_code(raw).unwrap_or((BrowserErrorCode::Internal, raw))
}

const TRUNCATED_ITEMS_PREFIX: &str = "…[truncated ";

fn json_len(v: &Value) -> usize {
    serde_json::to_string(v).map(|s| s.len()).unwrap_or(usize::MAX)
}

/// Shrinks the single largest shrinkable node (array with >1 items, or long string) in place.
fn shrink_largest_node(v: &mut Value) -> bool {
    match v {
        Value::Array(items) => {
            let mut omitted: u64 = 0;
            if let Some(Value::String(last)) = items.last() {
                if let Some(rest) = last.strip_prefix(TRUNCATED_ITEMS_PREFIX) {
                    omitted = rest
                        .split_whitespace()
                        .next()
                        .and_then(|n| n.parse::<u64>().ok())
                        .unwrap_or(0);
                    if omitted > 0 {
                        items.pop();
                    }
                }
            }
            let real_len = items.len();
            if real_len > 1 {
                let keep = real_len / 2;
                omitted += (real_len - keep) as u64;
                items.truncate(keep);
                items.push(Value::String(format!(
                    "{}{} more items]",
                    TRUNCATED_ITEMS_PREFIX, omitted
                )));
                return true;
            }
            let shrunk = items.first_mut().map(shrink_largest_node).unwrap_or(false);
            if omitted > 0 {
                items.push(Value::String(format!(
                    "{}{} more items]",
                    TRUNCATED_ITEMS_PREFIX, omitted
                )));
            }
            shrunk
        }
        Value::Object(map) => {
            let largest = map
                .iter()
                .map(|(k, val)| (k.clone(), json_len(val)))
                .max_by_key(|(_, len)| *len)
                .map(|(k, _)| k);
            match largest.and_then(|k| map.get_mut(&k)) {
                Some(child) => shrink_largest_node(child),
                None => false,
            }
        }
        Value::String(s) => {
            let count = s.chars().count();
            if count <= 64 {
                return false;
            }
            let keep: String = s.chars().take(count / 2).collect();
            *s = format!("{}...[truncated]", keep);
            true
        }
        _ => false,
    }
}

/// Caps the TOTAL serialized size of an AI-facing JSON payload at `max_bytes` by repeatedly
/// halving the largest array (appending a `"…[truncated N more items]"` marker) or string.
/// Returns `(value, truncated)`; falls back to a small `{ ok:false, truncated:true }` stub.
pub fn cap_json_total_size(mut val: Value, max_bytes: usize) -> (Value, bool) {
    let mut truncated = false;
    for _ in 0..256 {
        if json_len(&val) <= max_bytes {
            return (val, truncated);
        }
        if !shrink_largest_node(&mut val) {
            break;
        }
        truncated = true;
    }
    if json_len(&val) <= max_bytes {
        return (val, truncated);
    }
    (
        serde_json::json!({
            "ok": false,
            "truncated": true,
            "error": format!("Result exceeded {} bytes and was omitted", max_bytes),
        }),
        true,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_error_codes_round_trip_and_map_http_status() {
        let e = BrowserErrorCode::TabNotFound.err("未找到标签页: tab_9");
        assert_eq!(e, "tab_not_found: 未找到标签页: tab_9");
        assert_eq!(
            classify_browser_error(&e),
            (BrowserErrorCode::TabNotFound, "未找到标签页: tab_9")
        );
        // No double prefix
        assert_eq!(BrowserErrorCode::InvalidInput.err(&e), e);
        assert_eq!(
            classify_browser_error("something exploded: boom"),
            (BrowserErrorCode::Internal, "something exploded: boom")
        );
        assert_eq!(BrowserErrorCode::TabNotFound.http_status(), 404);
        assert_eq!(BrowserErrorCode::ElementNotFound.http_status(), 404);
        assert_eq!(BrowserErrorCode::Timeout.http_status(), 504);
        assert_eq!(BrowserErrorCode::Unsupported.http_status(), 503);
        assert_eq!(BrowserErrorCode::NotReady.http_status(), 503);
        assert_eq!(BrowserErrorCode::InvalidInput.http_status(), 400);
        assert_eq!(BrowserErrorCode::ScriptError.http_status(), 422);
        assert_eq!(BrowserErrorCode::Internal.http_status(), 500);
        assert_eq!(BrowserErrorCode::Internal.as_str(), "browser_error");
        for c in BrowserErrorCode::ALL {
            assert_eq!(BrowserErrorCode::from_code(c.as_str()), Some(c));
        }
    }

    #[test]
    fn cap_json_total_size_truncates_arrays_and_strings() {
        let small = serde_json::json!({ "ok": true, "text": "hi" });
        assert_eq!(cap_json_total_size(small.clone(), 1000), (small, false));

        let elements: Vec<Value> = (0..2000)
            .map(|i| serde_json::json!({ "ref": format!("@e{}", i), "text": "x".repeat(40) }))
            .collect();
        let big = serde_json::json!({ "ok": true, "text": "y".repeat(30_000), "elements": elements });
        let (capped, truncated) = cap_json_total_size(big, 64 * 1024);
        assert!(truncated);
        assert!(serde_json::to_string(&capped).unwrap().len() <= 64 * 1024);
        assert_eq!(capped["ok"], serde_json::json!(true));
        let arr = capped["elements"].as_array().unwrap();
        let marker = arr.last().unwrap().as_str().unwrap();
        assert!(marker.starts_with(TRUNCATED_ITEMS_PREFIX), "marker: {}", marker);
        let kept = arr.len() as u64 - 1;
        let omitted: u64 = marker[TRUNCATED_ITEMS_PREFIX.len()..]
            .split_whitespace()
            .next()
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(kept + omitted, 2000);

        let huge_str = serde_json::json!({ "result": "z".repeat(200_000) });
        let (c2, t2) = cap_json_total_size(huge_str, 4096);
        assert!(t2);
        assert!(serde_json::to_string(&c2).unwrap().len() <= 4096);
        assert!(c2["result"].as_str().unwrap().ends_with("...[truncated]"));
    }

    #[test]
    fn prune_capture_dir_keeps_newest_captures_only() {
        let dir = std::env::temp_dir().join(format!(
            "wf-cap-prune-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..5 {
            std::fs::write(dir.join(format!("cap_100{}_abcd.png", i)), b"x").unwrap();
        }
        std::fs::write(dir.join("keep_me.txt"), b"y").unwrap();
        assert_eq!(prune_capture_dir(&dir, 2), 3);
        let mut left: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        left.sort();
        assert_eq!(left.len(), 3);
        assert!(left.contains(&"keep_me.txt".to_string()));
        assert_eq!(prune_capture_dir(&dir, 2), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_browser_url_enforces_strict_allowlist() {
        assert_eq!(validate_browser_url("").unwrap(), "about:blank");
        assert_eq!(validate_browser_url("  about:blank  ").unwrap(), "about:blank");
        assert_eq!(
            validate_browser_url("https://github.com/org/repo").unwrap(),
            "https://github.com/org/repo"
        );
        assert_eq!(
            validate_browser_url("http://127.0.0.1:8765/api/health").unwrap(),
            "http://127.0.0.1:8765/api/health"
        );
        assert_eq!(
            validate_browser_url("github.com").unwrap(),
            "https://github.com"
        );
        assert_eq!(
            validate_browser_url("docs.rs/tauri/latest").unwrap(),
            "https://docs.rs/tauri/latest"
        );
        assert_eq!(
            validate_browser_url("localhost:5173/app").unwrap(),
            "http://localhost:5173/app"
        );
        assert_eq!(
            validate_browser_url("127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            validate_browser_url("example.com:8443/path").unwrap(),
            "https://example.com:8443/path"
        );

        for blocked in [
            "file:///C:/Windows/System32/cmd.exe",
            "javascript:alert(1)",
            "JAVASCRIPT:void(0)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "tauri://localhost/index.html",
            "asset://localhost/secret",
            "edge://settings",
            "chrome://extensions",
            "http://",
            "https://exa mple.com",
            "https://example.com\nX-Injected: 1",
            "not a url",
            // Tauri privileged protocols exposed as http(s)://*.localhost on Windows
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "http://ipc.localhost/get_backend_endpoint",
            "http://asset.localhost/C:/secret.txt",
            "http://TAURI.LOCALHOST./",
            "http://tauri%2Elocalhost/",
            "http://tauri\u{3002}localhost/",
            "http://x.y.localhost:8080/",
            "http://tauri.localhost\\@github.com/",
            "tauri.localhost",
            "tauri.localhost/index.html",
            // userinfo smuggling
            "https://user:pass@example.com/",
            "https://github.com@evil.example/",
            // SSRF: cloud metadata, link-local, unspecified, IPv4-mapped/compatible, multicast
            "http://169.254.169.254/latest/meta-data/",
            "http://0.0.0.0:8080/",
            "http://0.1.2.3/",
            "http://224.0.0.1/",
            "http://255.255.255.255/",
            "http://[::]:8080/",
            "http://[fe80::1]/",
            "http://[ff02::1]/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://[::ffff:0.0.0.0]:8080/",
            "http://[::169.254.169.254]/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://foo.metadata.google.internal/",
            "http://metadata.azure.internal/",
            "http://instance-data.ec2.internal/",
        ] {
            assert!(
                validate_browser_url(blocked).is_err(),
                "expected URL to be rejected: {}",
                blocked
            );
        }

        // Local dev servers & RFC1918 LAN remain allowed
        for allowed in [
            "http://127.0.0.1:5173/app",
            "http://localhost:3000/",
            "http://[::1]:8080/",
            "http://192.168.1.10:8080/",
        ] {
            assert!(
                validate_browser_url(allowed).is_ok(),
                "expected URL to be allowed: {}",
                allowed
            );
        }
    }

    #[test]
    fn validate_browser_url_for_server_blocks_self_loop_and_ro_route_allowlist() {
        for blocked in [
            "http://127.0.0.1:8765/",
            "http://localhost:8765/api/health",
            "http://[::1]:8765/api/overview",
            "http://[::ffff:127.0.0.1]:8765/",
            "http://LOCALHOST.:8765/",
        ] {
            assert!(
                validate_browser_url_for_server(blocked, Some(8765)).is_err(),
                "expected self-loop URL to be rejected: {}",
                blocked
            );
        }
        assert!(validate_browser_url_for_server("http://127.0.0.1:5173/", Some(8765)).is_ok());
        assert!(validate_browser_url_for_server("about:blank", Some(8765)).is_ok());
        assert!(validate_browser_url_for_server("http://127.0.0.1:8765/", None).is_ok());

        assert!(is_browser_readonly_route_allowed("GET", "/api/browser/status"));
        assert!(is_browser_readonly_route_allowed("get", "/api/browser/captures/cap_1.png"));
        assert!(is_browser_readonly_route_allowed("POST", "/api/browser/snapshot"));
        assert!(is_browser_readonly_route_allowed("POST", "/api/browser/console"));
        assert!(is_browser_readonly_route_allowed("POST", "/api/browser/network"));
        assert!(is_browser_readonly_route_allowed("POST", "/api/browser/screenshot"));
        assert!(is_browser_readonly_route_allowed("POST", "/api/browser/panel"));
        for denied in [
            ("POST", "/api/browser/open"),
            ("POST", "/api/browser/navigate"),
            ("POST", "/api/browser/history"),
            ("POST", "/api/browser/act"),
            ("POST", "/api/browser/eval"),
            ("POST", "/api/browser/viewport"),
            ("POST", "/api/browser/tabs/switch"),
            ("POST", "/api/browser/tabs/close"),
            ("POST", "/api/browser/spaces/switch"),
            ("GET", "/api/settings"),
            ("GET", "/api/browser/status/extra"),
        ] {
            assert!(
                !is_browser_readonly_route_allowed(denied.0, denied.1),
                "expected route to be denied for RO browser token: {} {}",
                denied.0,
                denied.1
            );
        }
    }

    #[test]
    fn sanitize_space_id_allows_safe_ids_and_blocks_traversal() {
        assert_eq!(sanitize_space_id("").unwrap(), "default");
        assert_eq!(sanitize_space_id("   ").unwrap(), "default");
        assert_eq!(sanitize_space_id("dev").unwrap(), "dev");
        assert_eq!(sanitize_space_id("work_space-01").unwrap(), "work_space-01");

        for bad in [
            "..",
            "../other",
            "a/b",
            "a\\b",
            "space name",
            "bad.dot",
            "space:1",
            &"a".repeat(33),
        ] {
            assert!(
                sanitize_space_id(bad).is_err(),
                "expected space id to be rejected: {}",
                bad
            );
        }
    }

    #[test]
    fn capture_filename_and_base64_and_png_helpers_work() {
        assert!(is_valid_capture_filename("cap_1700000000_abcd1234.png"));
        assert!(!is_valid_capture_filename("../cap.png"));
        assert!(!is_valid_capture_filename(".hidden.png"));
        assert!(!is_valid_capture_filename("cap.jpg"));
        assert!(!is_valid_capture_filename("sub/cap.png"));

        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(decode_base64("SGVs\nbG8gV29ybGQ=").unwrap(), b"Hello World");
        assert!(decode_base64("not_valid!").is_err());

        // Minimal 24-byte PNG signature + IHDR for 1280x720
        let mut png = vec![137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13];
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&1280u32.to_be_bytes());
        png.extend_from_slice(&720u32.to_be_bytes());
        assert_eq!(parse_png_dimensions(&png), Some((1280, 720)));
        assert_eq!(parse_png_dimensions(b"not-a-png"), None);
    }

    #[test]
    fn viewport_validation_and_zoom_helpers_work() {
        assert_eq!(validate_viewport_dims(1440, 900).unwrap(), (1440, 900));
        assert_eq!(validate_viewport_dims(240, 240).unwrap(), (240, 240));
        assert_eq!(validate_viewport_dims(3840, 2160).unwrap(), (3840, 2160));
        assert!(validate_viewport_dims(120, 900).is_err());
        assert!(validate_viewport_dims(5000, 900).is_err());
        assert!(validate_viewport_dims(1440, 100).is_err());
        assert!(validate_viewport_dims(1440, 3000).is_err());

        assert_eq!(validate_device_scale_factor(1.0).unwrap(), 1.0);
        assert_eq!(validate_device_scale_factor(2.0).unwrap(), 2.0);
        assert!(validate_device_scale_factor(0.2).is_err());
        assert!(validate_device_scale_factor(4.0).is_err());
        assert!(validate_device_scale_factor(f64::NAN).is_err());

        assert_eq!(compute_auto_fit_zoom(600.0, 600.0), 1.0);
        assert_eq!(compute_auto_fit_zoom(600.0, 605.0), 1.0);
        assert_eq!(compute_auto_fit_zoom(580.0, 1000.0), 0.58);
        assert_eq!(compute_auto_fit_zoom(300.0, 1200.0), 0.45);
        assert_eq!(compute_auto_fit_zoom(0.0, 1000.0), 1.0);

        assert_eq!(compute_fixed_fit_zoom(1440.0, 1440), 1.0);
        assert_eq!(compute_fixed_fit_zoom(1600.0, 1440), 1.0);
        assert_eq!(compute_fixed_fit_zoom(720.0, 1440), 0.5);
        assert_eq!(compute_fixed_fit_zoom(200.0, 1920), 0.25);
        assert_eq!(compute_fixed_fit_zoom(600.0, 0), 1.0);
    }

    #[test]
    fn browser_reveal_flag_deserializes_with_default_and_alias() {
        let open_default: BrowserOpenTabReq = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(open_default.reveal, None);
        let open_false: BrowserOpenTabReq =
            serde_json::from_value(serde_json::json!({ "reveal": false })).unwrap();
        assert_eq!(open_false.reveal, Some(false));
        let open_alias: BrowserOpenTabReq =
            serde_json::from_value(serde_json::json!({ "show": true })).unwrap();
        assert_eq!(open_alias.reveal, Some(true));

        let act_default: BrowserActReq =
            serde_json::from_value(serde_json::json!({ "action": "click" })).unwrap();
        assert_eq!(act_default.reveal, None);
        let act_false: BrowserActReq =
            serde_json::from_value(serde_json::json!({ "action": "click", "reveal": false }))
                .unwrap();
        assert_eq!(act_false.reveal, Some(false));
        let act_alias: BrowserActReq =
            serde_json::from_value(serde_json::json!({ "action": "click", "show": true }))
                .unwrap();
        assert_eq!(act_alias.reveal, Some(true));

        let batch: BrowserActReq = serde_json::from_value(serde_json::json!({
            "actions": [
                { "action": "click", "target_ref": "@e1" },
                { "action": "fill", "targetRef": "@e2", "text": "hello" },
                { "action": "press", "key": "Enter" }
            ],
            "snapshot_after": true,
            "delay_ms": 30
        }))
        .unwrap();
        assert_eq!(batch.action, "");
        assert_eq!(batch.actions.as_ref().unwrap().len(), 3);
        assert_eq!(batch.actions.as_ref().unwrap()[1].target_ref.as_deref(), Some("@e2"));
        assert_eq!(batch.snapshot_after, Some(true));
        assert_eq!(batch.delay_ms, Some(30));

        // SnapshotReq, ScreenshotReq.som, ActReq.idle_ms, AXTree parser, quad_to_rect
        let snap_req: BrowserSnapshotReq = serde_json::from_value(serde_json::json!({
            "tab_id": "tab_1",
            "maxElements": 45,
            "viewportOnly": true,
            "includeAxTree": false,
            "som": true
        }))
        .unwrap();
        assert_eq!(snap_req.max_elements, Some(45));
        assert_eq!(snap_req.viewport_only, Some(true));
        assert_eq!(snap_req.include_ax_tree, Some(false));
        assert_eq!(snap_req.som, Some(true));

        let snap_req_snake: BrowserSnapshotReq = serde_json::from_value(serde_json::json!({
            "max_chars": 3000,
            "max_elements": 60,
            "viewport_only": false,
            "include_frames": true
        }))
        .unwrap();
        assert_eq!(snap_req_snake.max_chars, Some(3000));
        assert_eq!(snap_req_snake.max_elements, Some(60));
        assert_eq!(snap_req_snake.viewport_only, Some(false));
        assert_eq!(snap_req_snake.include_frames, Some(true));

        let tmp_up = std::env::temp_dir().join(format!("ade_br_up_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&tmp_up).unwrap();
        let ok_file = tmp_up.join("frame_01.png");
        let ok_cu = tmp_up.join("kernel.cu");
        let bad_env = tmp_up.join(".env");
        let bad_ov = tmp_up.join("local.overrides.json");
        let bad_db = tmp_up.join("runtime.db");
        std::fs::write(&ok_file, b"png").unwrap();
        std::fs::write(&ok_cu, b"__global__ void k(){}").unwrap();
        std::fs::write(&bad_env, b"SECRET=1").unwrap();
        std::fs::write(&bad_ov, b"{}").unwrap();
        std::fs::write(&bad_db, b"sqlite").unwrap();
        let valid = validate_browser_upload_paths(&format!(
            "{}\n{}",
            ok_file.to_string_lossy(),
            ok_cu.to_string_lossy()
        ))
        .unwrap();
        assert_eq!(valid.len(), 2);
        assert!(!valid[0].starts_with(r"\\?\"));
        assert!(validate_browser_upload_paths(&bad_env.to_string_lossy()).is_err());
        assert!(validate_browser_upload_paths(&bad_ov.to_string_lossy()).is_err());
        assert!(validate_browser_upload_paths(&bad_db.to_string_lossy()).is_err());
        let bad_profile_dir = tmp_up.join("runs").join("browser_profiles").join("default");
        std::fs::create_dir_all(&bad_profile_dir).unwrap();
        let bad_cookie = bad_profile_dir.join("Cookies");
        let bad_profile_txt = bad_profile_dir.join("note.txt");
        let bad_ssh_dir = tmp_up.join(".ssh");
        std::fs::create_dir_all(&bad_ssh_dir).unwrap();
        let bad_ssh_cfg = bad_ssh_dir.join("config");
        std::fs::write(&bad_cookie, b"sqlite").unwrap();
        std::fs::write(&bad_profile_txt, b"secret").unwrap();
        std::fs::write(&bad_ssh_cfg, b"Host *").unwrap();
        assert!(validate_browser_upload_paths(&bad_cookie.to_string_lossy()).is_err());
        assert!(validate_browser_upload_paths(&bad_profile_txt.to_string_lossy()).is_err());
        assert!(validate_browser_upload_paths(&bad_ssh_cfg.to_string_lossy()).is_err());
        assert!(validate_browser_upload_paths(&tmp_up.join("missing.png").to_string_lossy()).is_err());
        let _ = std::fs::remove_dir_all(&tmp_up);

        let shot_req: BrowserScreenshotReq =
            serde_json::from_value(serde_json::json!({ "som": true })).unwrap();
        assert_eq!(shot_req.som, Some(true));

        let idle_req: BrowserActReq = serde_json::from_value(serde_json::json!({
            "action": "wait_for_network_idle",
            "idleMs": 600
        }))
        .unwrap();
        assert_eq!(idle_req.idle_ms, Some(600));

        let ax_nodes = parse_cdp_ax_interactive_nodes(
            &serde_json::json!({
                "nodes": [
                    { "ignored": true, "backendDOMNodeId": 1, "role": { "value": "button" }, "name": { "value": "Hidden" } },
                    { "ignored": false, "backendDOMNodeId": 2, "role": { "value": "button" }, "name": { "value": "Disabled" }, "properties": [{ "name": "disabled", "value": { "value": true } }] },
                    { "ignored": false, "backendDOMNodeId": 3, "role": { "value": "generic" }, "name": { "value": "Div" } },
                    { "ignored": false, "backendDOMNodeId": 4, "role": { "value": "button" }, "name": { "value": "Save" }, "description": { "value": "Save document" } },
                    { "ignored": false, "backendDOMNodeId": 4, "role": { "value": "button" }, "name": { "value": "Dup" } },
                    { "ignored": false, "backendDOMNodeId": 5, "role": { "value": "textbox" }, "name": { "value": "" }, "value": { "value": "abc" } },
                    { "ignored": false, "backendDOMNodeId": 6, "role": { "value": "link" }, "name": { "value": "" } }
                ]
            }),
            20,
        );
        assert_eq!(ax_nodes.len(), 2);
        assert_eq!(ax_nodes[0].backend_node_id, 4);
        assert_eq!(ax_nodes[0].role, "button");
        assert_eq!(ax_nodes[0].name, "Save");
        assert_eq!(ax_nodes[0].description.as_deref(), Some("Save document"));
        assert_eq!(ax_nodes[1].backend_node_id, 5);
        assert_eq!(ax_nodes[1].value.as_deref(), Some("abc"));

        assert_eq!(
            quad_to_rect(&[10.0, 20.0, 110.0, 20.0, 110.0, 60.0, 10.0, 60.0]),
            Some((10.0, 20.0, 100.0, 40.0))
        );
        assert_eq!(quad_to_rect(&[10.0, 20.0]), None);
        assert_eq!(
            quad_to_rect(&[10.0, 20.0, 10.5, 20.0, 10.5, 20.5, 10.0, 20.5]),
            None
        );
    }
}
