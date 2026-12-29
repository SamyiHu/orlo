//! In-process HTTP bridge for Orlo's built-in Desktop Computer-Use subsystem
//! (`/api/desktop/*`) plus zero-Python Tier 4 DSH plugin handlers for `computer-use`.
//!
//! All routes require Bearer authentication via `auth_middleware` and are explicitly blocked
//! for mobile scoped tokens (`wfm_*`). Read-only desktop tokens (`wfd_ro_*`) may only call
//! inspection/capture endpoints.

use crate::state::AppState;
use orlo_core::desktop_use::{
    classify_desktop_error, DesktopActReq, DesktopBindReq, DesktopErrorCode, DesktopReadTextReq,
    DesktopScreenshotReq, DesktopSnapshotReq,
};
use orlo_core::embedded_browser::is_valid_capture_filename;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

fn desktop_error_response(code: DesktopErrorCode, msg: &str) -> Response {
    let status =
        StatusCode::from_u16(code.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (
        status,
        Json(json!({
            "ok": false,
            "error": msg,
            "code": code.as_str(),
            "detail": msg,
        })),
    )
        .into_response()
}

fn map_desktop_result(res: Result<Value, String>) -> Response {
    match res {
        Ok(val) => {
            if val.get("ok") == Some(&Value::Bool(false)) {
                if let Some(code) = val
                    .get("code")
                    .and_then(|v| v.as_str())
                    .and_then(DesktopErrorCode::from_code)
                {
                    let status = StatusCode::from_u16(code.http_status())
                        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                    return (status, Json(val)).into_response();
                }
            }
            Json(val).into_response()
        }
        Err(raw) => {
            let (code, msg) = classify_desktop_error(&raw);
            desktop_error_response(code, msg)
        }
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct ListWindowsBody {
    #[serde(default, alias = "includeMinimized")]
    pub include_minimized: bool,
}

#[derive(Deserialize, Default)]
pub(crate) struct EmergencyStopBody {
    #[serde(default = "default_true")]
    pub stopped: bool,
}

fn default_true() -> bool {
    true
}

pub(crate) async fn api_desktop_status(State(state): State<AppState>) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let res = tokio::task::spawn_blocking(move || host.status())
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_windows_get(
    State(state): State<AppState>,
    Query(q): Query<ListWindowsBody>,
) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let inc = q.include_minimized;
    let res = tokio::task::spawn_blocking(move || host.list_windows(inc))
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_windows_post(
    State(state): State<AppState>,
    body: Option<Json<ListWindowsBody>>,
) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let inc = body.map(|b| b.0.include_minimized).unwrap_or(false);
    let res = tokio::task::spawn_blocking(move || host.list_windows(inc))
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_bind(
    State(state): State<AppState>,
    Json(req): Json<DesktopBindReq>,
) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let res = tokio::task::spawn_blocking(move || host.bind_window(req))
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_unbind(State(state): State<AppState>) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let res = tokio::task::spawn_blocking(move || host.unbind_window())
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_emergency_stop(
    State(state): State<AppState>,
    body: Option<Json<EmergencyStopBody>>,
) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let stopped = body.map(|b| b.0.stopped).unwrap_or(true);
    let res = tokio::task::spawn_blocking(move || host.set_emergency_stop(stopped))
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_snapshot(
    State(state): State<AppState>,
    body: Option<Json<DesktopSnapshotReq>>,
) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let req = body.map(|b| b.0).unwrap_or_default();
    let res = tokio::task::spawn_blocking(move || host.snapshot(req))
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_read_text(
    State(state): State<AppState>,
    body: Option<Json<DesktopReadTextReq>>,
) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let req = body.map(|b| b.0).unwrap_or_default();
    let res = tokio::task::spawn_blocking(move || host.read_text(req))
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_act(
    State(state): State<AppState>,
    Json(req): Json<DesktopActReq>,
) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let res = tokio::task::spawn_blocking(move || host.act(req))
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn api_desktop_screenshot(
    State(state): State<AppState>,
    body: Option<Json<DesktopScreenshotReq>>,
) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let req = body.map(|b| b.0).unwrap_or_default();
    let res = tokio::task::spawn_blocking(move || host.screenshot(req))
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn serve_desktop_capture_file(state: &AppState, filename: &str) -> Response {
    if !is_valid_capture_filename(filename) {
        return desktop_error_response(DesktopErrorCode::InvalidInput, "invalid capture filename");
    }
    let path = state
        .data_dir
        .join("runs")
        .join("desktop_captures")
        .join(filename);
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/png"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => desktop_error_response(DesktopErrorCode::ElementNotFound, "capture image not found"),
    }
}

pub(crate) async fn api_desktop_get_capture(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    serve_desktop_capture_file(&state, &filename).await
}

// ============================================================================
// Zero-Python Tier 4 DSH Plugin Handlers for `plugins/computer-use/client.js`
// ============================================================================

pub(crate) async fn handle_computer_use_dsh_config(state: &AppState, workspace: String) -> Response {
    let host = Arc::clone(&state.desktop_use);
    let status = tokio::task::spawn_blocking(move || host.status())
        .await
        .unwrap_or_else(|e| Err(format!("desktop_error: {}", e)))
        .unwrap_or_else(|e| json!({ "ok": false, "supported": false, "error": e }));
    Json(json!({
        "ok": true,
        "workspace": workspace,
        "platform": std::env::consts::OS,
        "engine": status.get("engine").cloned().unwrap_or_else(|| json!("rust-win32-uia")),
        "supported": status.get("supported").and_then(|v| v.as_bool()).unwrap_or(false),
        "status": status,
    }))
    .into_response()
}

pub(crate) async fn handle_computer_use_dsh_op(state: &AppState, body: Value) -> Response {
    let action = body
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("status")
        .trim()
        .to_ascii_lowercase();
    let host = Arc::clone(&state.desktop_use);
    let res = tokio::task::spawn_blocking(move || match action.as_str() {
        "ping" | "status" => host.status(),
        "windows" | "list_windows" => {
            let inc = body
                .get("include_minimized")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            host.list_windows(inc)
        }
        "bind" => {
            let req: DesktopBindReq = serde_json::from_value(body).unwrap_or_default();
            host.bind_window(req)
        }
        "unbind" => host.unbind_window(),
        "emergency_stop" => {
            let stopped = body
                .get("stopped")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            host.set_emergency_stop(stopped)
        }
        "snapshot" => {
            let req: DesktopSnapshotReq = serde_json::from_value(body).unwrap_or_default();
            host.snapshot(req)
        }
        "read_text" => {
            let req: DesktopReadTextReq = serde_json::from_value(body).unwrap_or_default();
            host.read_text(req)
        }
        "act" => {
            let payload = body.get("payload").cloned().unwrap_or(body);
            let req: DesktopActReq = serde_json::from_value(payload).unwrap_or_default();
            host.act(req)
        }
        "screenshot" => {
            let req: DesktopScreenshotReq = serde_json::from_value(body).unwrap_or_default();
            host.screenshot(req)
        }
        other => Err(DesktopErrorCode::InvalidInput.err(format!("unsupported op '{}'", other))),
    })
    .await
    .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));
    map_desktop_result(res)
}

pub(crate) async fn handle_computer_use_dsh_subpath(state: &AppState, subpath: &str) -> Response {
    let clean = subpath.trim_start_matches('/');
    if let Some(fname) = clean.strip_prefix("captures/") {
        return serve_desktop_capture_file(state, fname).await;
    }
    desktop_error_response(
        DesktopErrorCode::InvalidInput,
        &format!("unsupported computer-use subpath '{}'", clean),
    )
}
