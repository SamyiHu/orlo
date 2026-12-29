//! E3: Mobile Inbox Remote Access Status, Config, Scoped Token Rotation/Revocation & Dynamic Listener.

use crate::build_router;
use crate::state::{structured_error, AppState, RemoteListenerHandle};
use orlo_core::remote_access::{
    self, detect_network_ips, load_remote_access_config, revoke_mobile_tokens, rotate_mobile_token,
    token_preview, update_remote_config, RemoteAccessConfig,
};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use tokio::sync::watch;

pub(crate) async fn stop_remote_listener(state: &AppState) {
    let handle = {
        let mut guard = state.remote_listener.lock().await;
        guard.take()
    };
    if let Some(h) = handle {
        let _ = h.shutdown_tx.send(true);
        let _ = h.task.await;
    }
}

/// Reconciles the optional secondary LAN / Tailscale mobile-only HTTP listener with `cfg`.
/// In `loopback` mode (or when disabled), no external port is bound.
pub(crate) async fn reconcile_remote_listener(
    state: &AppState,
    cfg: &RemoteAccessConfig,
) -> Result<Option<SocketAddr>, String> {
    if !cfg.enabled || cfg.bind_mode == "loopback" || cfg.mobile_token.trim().is_empty() {
        stop_remote_listener(state).await;
        return Ok(None);
    }

    let ips = tokio::task::spawn_blocking(detect_network_ips)
        .await
        .unwrap_or_default();

    let target_ip: IpAddr = if cfg.bind_mode == "tailscale" {
        let ts = ips
            .tailscale_ips
            .first()
            .ok_or_else(|| {
                "未检测到本机 Tailscale 网卡 IP (100.64.0.0/10)，请先启动 Tailscale 或切换为「局域网 (LAN)」模式。".to_string()
            })?;
        ts.parse::<Ipv4Addr>()
            .map(IpAddr::V4)
            .map_err(|e| format!("无效的 Tailscale IP '{}': {}", ts, e))?
    } else {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    };

    let desired_port = cfg.remote_port.unwrap_or_else(|| {
        if state.local_port > 0 && state.local_port < 65500 {
            state.local_port + 1
        } else {
            8766
        }
    });

    // Reuse existing listener if already bound to matching IP + mode
    {
        let guard = state.remote_listener.lock().await;
        if let Some(ref existing) = *guard {
            if existing.bind_mode == cfg.bind_mode && existing.bind_addr.ip() == target_ip {
                return Ok(Some(existing.bind_addr));
            }
        }
    }

    stop_remote_listener(state).await;

    let std_listener = match std::net::TcpListener::bind(SocketAddr::new(target_ip, desired_port)) {
        Ok(l) => l,
        Err(_) => std::net::TcpListener::bind(SocketAddr::new(target_ip, 0))
            .map_err(|e| format!("无法绑定远程监听地址 {}: {}", target_ip, e))?,
    };
    std_listener
        .set_nonblocking(true)
        .map_err(|e| format!("set_nonblocking failed: {}", e))?;
    let bound_addr = std_listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {}", e))?;
    let tokio_listener = tokio::net::TcpListener::from_std(std_listener)
        .map_err(|e| format!("tokio TcpListener failed: {}", e))?;

    let mut mobile_state = state.clone();
    mobile_state.remote_listener_only = true;
    let app = build_router(mobile_state);

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let task = tokio::spawn(async move {
        let _ = axum::serve(tokio_listener, app)
            .with_graceful_shutdown(async move {
                while !*shutdown_rx.borrow() {
                    if shutdown_rx.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await;
    });

    {
        let mut guard = state.remote_listener.lock().await;
        *guard = Some(RemoteListenerHandle {
            bind_addr: bound_addr,
            bind_mode: cfg.bind_mode.clone(),
            shutdown_tx,
            task,
        });
    }

    Ok(Some(bound_addr))
}

async fn build_remote_status_payload(
    state: &AppState,
    cfg: &RemoteAccessConfig,
    listener_error: Option<String>,
) -> Value {
    let ips = tokio::task::spawn_blocking(detect_network_ips)
        .await
        .unwrap_or_default();
    let active_bound = {
        let guard = state.remote_listener.lock().await;
        guard.as_ref().map(|h| h.bind_addr)
    };

    let (host_for_url, port_for_url) = if let Some(addr) = active_bound {
        let h = if addr.ip().is_unspecified() {
            ips.default_lan_ip
                .clone()
                .or_else(|| ips.tailscale_ips.first().cloned())
                .unwrap_or_else(|| "127.0.0.1".to_string())
        } else {
            addr.ip().to_string()
        };
        (h, addr.port())
    } else {
        let h = match cfg.bind_mode.as_str() {
            "tailscale" => ips
                .tailscale_ips
                .first()
                .cloned()
                .unwrap_or_else(|| "127.0.0.1".to_string()),
            "lan" => ips
                .default_lan_ip
                .clone()
                .unwrap_or_else(|| "127.0.0.1".to_string()),
            _ => "127.0.0.1".to_string(),
        };
        (h, state.local_port)
    };

    let has_token = !cfg.mobile_token.trim().is_empty();
    let pairing_url = if cfg.enabled && has_token && port_for_url > 0 {
        format!(
            "http://{}:{}/mobile-inbox?token={}",
            host_for_url, port_for_url, cfg.mobile_token
        )
    } else {
        String::new()
    };
    let loopback_preview_url = if cfg.enabled && has_token && state.local_port > 0 {
        format!(
            "http://127.0.0.1:{}/mobile-inbox?token={}",
            state.local_port, cfg.mobile_token
        )
    } else {
        String::new()
    };

    json!({
        "enabled": cfg.enabled,
        "bind_mode": cfg.bind_mode,
        "remote_port": cfg.remote_port,
        "active_bind_addr": active_bound.map(|a| a.to_string()),
        "local_port": state.local_port,
        "default_lan_ip": ips.default_lan_ip,
        "lan_ips": ips.lan_ips,
        "tailscale_ips": ips.tailscale_ips,
        "mobile_token_active": cfg.enabled && has_token,
        "token_preview": token_preview(&cfg.mobile_token),
        "token_created_at": cfg.token_created_at,
        "pairing_url": pairing_url,
        "loopback_preview_url": loopback_preview_url,
        "listener_error": listener_error,
    })
}

pub(crate) async fn api_remote_access_status(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    let cfg = tokio::task::spawn_blocking(move || load_remote_access_config(&dir))
        .await
        .unwrap_or_default();
    let payload = build_remote_status_payload(&state, &cfg, None).await;
    Json(payload).into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct UpdateRemoteAccessBody {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    bind_mode: Option<String>,
    #[serde(default)]
    remote_port: Option<Option<u16>>,
}

pub(crate) async fn api_remote_access_update(
    State(state): State<AppState>,
    Json(body): Json<UpdateRemoteAccessBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let cfg = tokio::task::spawn_blocking(move || {
        update_remote_config(&dir, body.enabled, body.bind_mode.as_deref(), body.remote_port)
    })
    .await
    .unwrap_or_default();

    let listener_error = match reconcile_remote_listener(&state, &cfg).await {
        Ok(_) => None,
        Err(e) => Some(e),
    };
    let payload = build_remote_status_payload(&state, &cfg, listener_error).await;
    let _ = state.events_tx.send(json!({
        "type": "remote_access_updated",
        "enabled": cfg.enabled,
        "bind_mode": cfg.bind_mode,
    }));
    Json(payload).into_response()
}

pub(crate) async fn api_remote_access_rotate_token(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    let cfg = tokio::task::spawn_blocking(move || rotate_mobile_token(&dir))
        .await
        .unwrap_or_default();
    let listener_error = match reconcile_remote_listener(&state, &cfg).await {
        Ok(_) => None,
        Err(e) => Some(e),
    };
    let payload = build_remote_status_payload(&state, &cfg, listener_error).await;
    Json(payload).into_response()
}

pub(crate) async fn api_remote_access_revoke(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    let cfg = tokio::task::spawn_blocking(move || revoke_mobile_tokens(&dir))
        .await
        .unwrap_or_default();
    stop_remote_listener(&state).await;
    if cfg.mobile_token.is_empty() {
        let payload = build_remote_status_payload(&state, &cfg, None).await;
        return Json(payload).into_response();
    }
    structured_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "revoke_failed",
        "Failed to revoke mobile tokens",
    )
}

#[allow(dead_code)]
fn _remote_access_mod_ref() {
    let _ = remote_access::MOBILE_TOKEN_PREFIX;
}
