//! E3: Opt-in LAN / Tailscale Mobile Inbox Remote Approval Configuration & Security Scope.
//!
//! Security invariants:
//! - Disabled by default (`enabled: false`, `bind_mode: "loopback"`). Never exposes a LAN port
//!   without explicit user opt-in.
//! - Mobile tokens carry the `wf_mob_` prefix and are strictly isolated from the desktop
//!   main `access_token`.
//! - Mobile scoped tokens can ONLY access Inbox read, SSE notifications, and human approval
//!   endpoints (`is_mobile_scoped_route_allowed`), and receive `403 Forbidden` on any settings,
//!   plugin, project, or admin mutation route.
//! - Revoking or rotating immediately invalidates previous mobile tokens (`401 Unauthorized`).

use crate::settings::{load_app_settings, save_app_settings, utc_now_iso};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::net::{Ipv4Addr, UdpSocket};
use std::path::Path;

pub const MOBILE_TOKEN_PREFIX: &str = "wf_mob_";

fn default_bind_mode() -> String {
    "loopback".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RemoteAccessConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_bind_mode")]
    pub bind_mode: String,
    #[serde(default)]
    pub mobile_token: String,
    #[serde(default)]
    pub token_created_at: Option<String>,
    #[serde(default)]
    pub remote_port: Option<u16>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

impl Default for RemoteAccessConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bind_mode: default_bind_mode(),
            mobile_token: String::new(),
            token_created_at: None,
            remote_port: None,
            extra: BTreeMap::new(),
        }
    }
}

pub fn normalize_bind_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "tailscale" | "ts" => "tailscale",
        "lan" | "all" | "0.0.0.0" => "lan",
        _ => "loopback",
    }
}

pub fn generate_mobile_token() -> String {
    let u1 = uuid::Uuid::new_v4().simple().to_string();
    let u2 = uuid::Uuid::new_v4().simple().to_string();
    format!("{}{}{}", MOBILE_TOKEN_PREFIX, u1, &u2[..16])
}

pub fn load_remote_access_config(data_dir: &Path) -> RemoteAccessConfig {
    let app = load_app_settings(data_dir);
    let mut cfg: RemoteAccessConfig = app
        .get("remote_access")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    cfg.bind_mode = normalize_bind_mode(&cfg.bind_mode).to_string();
    cfg
}

pub fn save_remote_access_config(data_dir: &Path, cfg: &RemoteAccessConfig) -> RemoteAccessConfig {
    let mut normalized = cfg.clone();
    normalized.bind_mode = normalize_bind_mode(&normalized.bind_mode).to_string();
    let val = serde_json::to_value(&normalized).unwrap_or_else(|_| json!({}));
    let _ = save_app_settings(data_dir, &json!({ "remote_access": val }));
    normalized
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct DetectedNetworkIps {
    pub default_lan_ip: Option<String>,
    pub lan_ips: Vec<String>,
    pub tailscale_ips: Vec<String>,
}

fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    // Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 .. 100.127.255.255)
    let o = ip.octets();
    o[0] == 100 && (o[1] >= 64 && o[1] <= 127)
}

fn is_private_lan_ipv4(ip: Ipv4Addr) -> bool {
    if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || is_tailscale_ipv4(ip) {
        return false;
    }
    let o = ip.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

fn extract_ipv4_tokens(text: &str) -> Vec<Ipv4Addr> {
    let mut out = Vec::new();
    for raw in text.split(|c: char| !c.is_ascii_digit() && c != '.') {
        if raw.len() < 7 || raw.len() > 15 {
            continue;
        }
        if raw.chars().filter(|&c| c == '.').count() != 3 {
            continue;
        }
        if let Ok(ip) = raw.parse::<Ipv4Addr>() {
            out.push(ip);
        }
    }
    out
}

/// Pure-local detection of LAN & Tailscale IPv4 addresses (zero outbound network traffic).
pub fn detect_network_ips() -> DetectedNetworkIps {
    let mut lan_set = BTreeSet::new();
    let mut ts_set = BTreeSet::new();
    let mut default_lan: Option<String> = None;

    // 1. OS routing table local address probe (UDP connect never sends packets)
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(std::net::SocketAddr::V4(v4)) = sock.local_addr() {
                let ip = *v4.ip();
                if is_tailscale_ipv4(ip) {
                    ts_set.insert(ip.to_string());
                } else if is_private_lan_ipv4(ip) {
                    default_lan = Some(ip.to_string());
                    lan_set.insert(ip.to_string());
                }
            }
        }
    }

    // 2. Enumerate local adapters via OS native command (hidden window on Windows)
    let cmd_out = if cfg!(target_os = "windows") {
        let mut cmd = std::process::Command::new("ipconfig");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd.output().ok()
    } else {
        std::process::Command::new("ip")
            .args(["-4", "addr", "show"])
            .output()
            .ok()
            .or_else(|| std::process::Command::new("ifconfig").output().ok())
    };

    if let Some(out) = cmd_out {
        let text = String::from_utf8_lossy(&out.stdout);
        for ip in extract_ipv4_tokens(&text) {
            // Skip subnet masks like 255.x.x.x or gateway-only broadcast x.x.x.255 / x.x.x.0
            let o = ip.octets();
            if o[0] == 255 || o[3] == 0 || o[3] == 255 {
                continue;
            }
            if is_tailscale_ipv4(ip) {
                ts_set.insert(ip.to_string());
            } else if is_private_lan_ipv4(ip) {
                lan_set.insert(ip.to_string());
            }
        }
    }

    let lan_ips: Vec<String> = lan_set.into_iter().collect();
    let tailscale_ips: Vec<String> = ts_set.into_iter().collect();
    if default_lan.is_none() {
        default_lan = lan_ips.first().cloned();
    }

    DetectedNetworkIps {
        default_lan_ip: default_lan,
        lan_ips,
        tailscale_ips,
    }
}

pub fn token_preview(tok: &str) -> String {
    let trimmed = tok.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() <= 16 {
        return format!("{}...", &trimmed[..trimmed.len().min(6)]);
    }
    format!("{}...{}", &trimmed[..12], &trimmed[trimmed.len() - 4..])
}

/// Strictly validates whether a `(method, path)` pair is permitted for a mobile scoped token.
///
/// Allowed routes ONLY:
/// - `GET /api/health`
/// - `GET /api/inbox`
/// - `POST /api/inbox/dismiss` (Dismiss non-blocking bot failure alerts)
/// - `GET /api/events` (read-only SSE stream)
/// - `POST /api/runs/{run_id}/approve` (L2 workflow human gate)
/// - `POST /api/supervisor/sessions/{session_id}/permissions/{request_id}` (Agent tool approval)
/// - `POST /api/programs/{program_id}/board/{review_id}/decide` (Multi-project board decision)
/// - `POST /api/proposals/{proposal_id}/review` (Evolution proposal human review)
pub fn is_mobile_scoped_route_allowed(method: &str, path: &str) -> bool {
    if path.contains("..") || path.contains('\\') {
        return false;
    }
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    match (method.to_ascii_uppercase().as_str(), segs.as_slice()) {
        ("GET", ["api", "health"]) => true,
        ("GET", ["api", "inbox"]) => true,
        ("POST", ["api", "inbox", "dismiss"]) => true,
        ("GET", ["api", "events"]) => true,
        ("POST", ["api", "runs", id, "approve"]) if !id.is_empty() => true,
        ("POST", ["api", "supervisor", "sessions", sid, "permissions", rid])
            if !sid.is_empty() && !rid.is_empty() =>
        {
            true
        }
        ("POST", ["api", "programs", pid, "board", rid, "decide"])
            if !pid.is_empty() && !rid.is_empty() =>
        {
            true
        }
        ("POST", ["api", "proposals", pid, "review"]) if !pid.is_empty() => true,
        _ => false,
    }
}

pub fn update_remote_config(
    data_dir: &Path,
    enabled: Option<bool>,
    bind_mode: Option<&str>,
    remote_port: Option<Option<u16>>,
) -> RemoteAccessConfig {
    let mut cfg = load_remote_access_config(data_dir);
    if let Some(en) = enabled {
        cfg.enabled = en;
    }
    if let Some(bm) = bind_mode {
        cfg.bind_mode = normalize_bind_mode(bm).to_string();
    }
    if let Some(rp) = remote_port {
        cfg.remote_port = rp.filter(|&p| p >= 1024);
    }
    if cfg.enabled && cfg.mobile_token.trim().is_empty() {
        cfg.mobile_token = generate_mobile_token();
        cfg.token_created_at = Some(utc_now_iso());
    }
    save_remote_access_config(data_dir, &cfg)
}

pub fn rotate_mobile_token(data_dir: &Path) -> RemoteAccessConfig {
    let mut cfg = load_remote_access_config(data_dir);
    cfg.mobile_token = generate_mobile_token();
    cfg.token_created_at = Some(utc_now_iso());
    save_remote_access_config(data_dir, &cfg)
}

pub fn revoke_mobile_tokens(data_dir: &Path) -> RemoteAccessConfig {
    let mut cfg = load_remote_access_config(data_dir);
    cfg.mobile_token.clear();
    cfg.token_created_at = None;
    save_remote_access_config(data_dir, &cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_scoped_route_allowlist_blocks_admin_and_permits_inbox_approvals() {
        assert!(is_mobile_scoped_route_allowed("GET", "/api/health"));
        assert!(is_mobile_scoped_route_allowed("GET", "/api/inbox"));
        assert!(is_mobile_scoped_route_allowed("POST", "/api/inbox/dismiss"));
        assert!(is_mobile_scoped_route_allowed("GET", "/api/events"));
        assert!(is_mobile_scoped_route_allowed("POST", "/api/runs/run_123/approve"));
        assert!(is_mobile_scoped_route_allowed(
            "POST",
            "/api/supervisor/sessions/s1/permissions/req_9"
        ));
        assert!(is_mobile_scoped_route_allowed(
            "POST",
            "/api/programs/p1/board/rev_1/decide"
        ));
        assert!(is_mobile_scoped_route_allowed("POST", "/api/proposals/prop_1/review"));

        // Must strictly reject admin, settings, plugins, themes, projects, and remote-access controls
        assert!(!is_mobile_scoped_route_allowed("GET", "/api/settings"));
        assert!(!is_mobile_scoped_route_allowed("PUT", "/api/settings"));
        assert!(!is_mobile_scoped_route_allowed("POST", "/api/plugins"));
        assert!(!is_mobile_scoped_route_allowed("DELETE", "/api/plugins/foo"));
        assert!(!is_mobile_scoped_route_allowed("PUT", "/api/themes/active"));
        assert!(!is_mobile_scoped_route_allowed("POST", "/api/remote-access/revoke"));
        assert!(!is_mobile_scoped_route_allowed("POST", "/api/projects/demo/git/commit"));
        assert!(!is_mobile_scoped_route_allowed("GET", "/api/runs/run_123/approve"));
        assert!(!is_mobile_scoped_route_allowed("POST", "/api/runs/../settings"));
    }

    #[test]
    fn remote_access_config_defaults_off_and_preserves_unknown_fields() {
        let dir = std::env::temp_dir().join(format!("ade_remote_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("runs")).unwrap();
        let def = load_remote_access_config(&dir);
        assert!(!def.enabled);
        assert_eq!(def.bind_mode, "loopback");
        assert!(def.mobile_token.is_empty());

        // Seed unknown field and verify lossless round-trip
        std::fs::write(
            dir.join("runs").join("settings.json"),
            json!({
                "remote_access": {
                    "enabled": false,
                    "bind_mode": "tailscale",
                    "x_future_policy": "mfa"
                }
            })
            .to_string(),
        )
        .unwrap();
        let updated = update_remote_config(&dir, Some(true), None, None);
        assert!(updated.enabled);
        assert_eq!(updated.bind_mode, "tailscale");
        assert!(updated.mobile_token.starts_with(MOBILE_TOKEN_PREFIX));
        assert_eq!(updated.extra.get("x_future_policy"), Some(&json!("mfa")));

        let old_tok = updated.mobile_token.clone();
        let rotated = rotate_mobile_token(&dir);
        assert_ne!(rotated.mobile_token, old_tok);

        let revoked = revoke_mobile_tokens(&dir);
        assert!(revoked.mobile_token.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
