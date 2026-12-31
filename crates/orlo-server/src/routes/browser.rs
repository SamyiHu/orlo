//! In-process HTTP bridge for Orlo's built-in desktop WebView2 browser (`/api/browser/*`).
//!
//! All `/api/browser/*` routes require Bearer authentication via `auth_middleware` and are
//! explicitly excluded from mobile scoped tokens. When running headless (`wf serve`) without a
//! desktop Tauri `EmbeddedBrowserHost`, routes fail cleanly with `503 desktop_browser_unavailable`.

use crate::state::{structured_error, AppState, BrowserTokenScope};
use orlo_core::embedded_browser::{
    classify_browser_error, is_valid_capture_filename, sanitize_space_id,
    validate_browser_url_for_server, validate_device_scale_factor, validate_viewport_dims,
    BrowserActReq, BrowserErrorCode, BrowserOpenTabReq, BrowserScreenshotReq,
    BrowserSetViewportReq, BrowserSnapshotReq, EmbeddedBrowserHost,
};
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

fn require_browser(state: &AppState) -> Result<&Arc<dyn EmbeddedBrowserHost>, Response> {
    state.embedded_browser.as_ref().ok_or_else(|| {
        structured_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "desktop_browser_unavailable",
            "Built-in browser is only available inside Orlo Desktop",
        )
    })
}

/// Builds a browser error response `{ ok:false, error, code, detail, stderr_tail, exit_code }`
/// (a superset of `structured_error`'s shape).
fn browser_error_response(code: BrowserErrorCode, msg: &str) -> Response {
    let status =
        StatusCode::from_u16(code.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (
        status,
        Json(json!({
            "ok": false,
            "error": msg,
            "code": code.as_str(),
            "detail": msg,
            "stderr_tail": "",
            "exit_code": Value::Null,
        })),
    )
        .into_response()
}

/// Maps host `Err("<code>: msg")` strings to HTTP statuses: `tab_not_found`/`element_not_found`
/// -> 404, `timeout` -> 504, `unsupported`/`not_ready` -> 503, `invalid_input` -> 400,
/// `script_error` -> 422, anything else -> 500 (`browser_error`).
fn map_browser_result(res: Result<Value, String>) -> Response {
    match res {
        Ok(val) => {
            if val.get("ok") == Some(&Value::Bool(false)) {
                if let Some(code) = val
                    .get("code")
                    .and_then(|v| v.as_str())
                    .and_then(BrowserErrorCode::from_code)
                {
                    let status = StatusCode::from_u16(code.http_status())
                        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                    return (status, Json(val)).into_response();
                }
            }
            Json(val).into_response()
        }
        Err(raw) => {
            let (code, msg) = classify_browser_error(&raw);
            browser_error_response(code, msg)
        }
    }
}

/// Defense-in-depth URL pre-validation (including self-loop port blocking) before handing
/// requests to the desktop host.
fn prevalidate_url(state: &AppState, raw: Option<&str>) -> Result<(), Response> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => validate_browser_url_for_server(u, Some(state.local_port))
            .map(|_| ())
            .map_err(|e| browser_error_response(BrowserErrorCode::InvalidInput, &e)),
        None => Ok(()),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct TabIdBody {
    #[serde(default)]
    pub tab_id: String,
}

#[derive(Deserialize, Default)]
pub(crate) struct SwitchSpaceBody {
    #[serde(default)]
    pub space: String,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct NavigateBody {
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub url: String,
}

#[derive(Deserialize, Default)]
pub(crate) struct HistoryBody {
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub direction: String,
}

#[derive(Deserialize, Default)]
pub(crate) struct EvalBody {
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub script: String,
}

#[derive(Deserialize, Default)]
pub(crate) struct ConsoleBody {
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub clear: Option<bool>,
}

#[derive(Deserialize, Default)]
pub(crate) struct PanelVisibilityBody {
    #[serde(default, alias = "show")]
    pub visible: bool,
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default, alias = "pluginId")]
    pub plugin_id: Option<String>,
}

pub(crate) async fn api_browser_status(State(state): State<AppState>) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    map_browser_result(host.status().await)
}

pub(crate) async fn api_browser_open(
    State(state): State<AppState>,
    Json(body): Json<BrowserOpenTabReq>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    if let Err(r) = prevalidate_url(&state, body.url.as_deref()) {
        return r;
    }
    if let Some(sp) = body.space.as_deref() {
        if let Err(e) = sanitize_space_id(sp) {
            return browser_error_response(BrowserErrorCode::InvalidInput, &e);
        }
    }
    map_browser_result(host.open_tab(body).await)
}

pub(crate) async fn api_browser_switch_tab(
    State(state): State<AppState>,
    Json(body): Json<TabIdBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    if body.tab_id.trim().is_empty() {
        return browser_error_response(BrowserErrorCode::InvalidInput, "tab_id is required");
    }
    map_browser_result(host.switch_tab(body.tab_id.trim()).await)
}

pub(crate) async fn api_browser_close_tab(
    State(state): State<AppState>,
    Json(body): Json<TabIdBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    if body.tab_id.trim().is_empty() {
        return browser_error_response(BrowserErrorCode::InvalidInput, "tab_id is required");
    }
    map_browser_result(host.close_tab(body.tab_id.trim()).await)
}

pub(crate) async fn api_browser_switch_space(
    State(state): State<AppState>,
    Json(body): Json<SwitchSpaceBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    if let Err(e) = sanitize_space_id(body.space.trim()) {
        return browser_error_response(BrowserErrorCode::InvalidInput, &e);
    }
    if let Err(r) = prevalidate_url(&state, body.url.as_deref()) {
        return r;
    }
    map_browser_result(host.switch_space(body.space.trim(), body.url.as_deref()).await)
}

pub(crate) async fn api_browser_navigate(
    State(state): State<AppState>,
    Json(body): Json<NavigateBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    if let Err(r) = prevalidate_url(&state, Some(&body.url)) {
        return r;
    }
    map_browser_result(host.navigate(body.tab_id.as_deref(), &body.url).await)
}

pub(crate) async fn api_browser_history(
    State(state): State<AppState>,
    Json(body): Json<HistoryBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    map_browser_result(host.history(body.tab_id.as_deref(), body.direction.trim()).await)
}

pub(crate) async fn api_browser_snapshot(
    State(state): State<AppState>,
    Json(body): Json<BrowserSnapshotReq>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    map_browser_result(host.snapshot(body).await)
}

pub(crate) async fn api_browser_act(
    State(state): State<AppState>,
    Json(body): Json<BrowserActReq>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    map_browser_result(host.act(body).await)
}

pub(crate) async fn api_browser_eval(
    State(state): State<AppState>,
    Json(body): Json<EvalBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    map_browser_result(host.eval(body.tab_id.as_deref(), &body.script).await)
}

pub(crate) async fn api_browser_console(
    State(state): State<AppState>,
    scope: Option<axum::Extension<BrowserTokenScope>>,
    Json(body): Json<ConsoleBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    let clear = body.clear.unwrap_or(false);
    if clear && matches!(scope, Some(axum::Extension(BrowserTokenScope::ReadOnly))) {
        return structured_error(
            StatusCode::FORBIDDEN,
            "browser_readonly_forbidden",
            "只读浏览器凭证禁止清空控制台日志",
        );
    }
    map_browser_result(host.console(body.tab_id.as_deref(), clear).await)
}

pub(crate) async fn api_browser_network(
    State(state): State<AppState>,
    scope: Option<axum::Extension<BrowserTokenScope>>,
    Json(body): Json<ConsoleBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    let clear = body.clear.unwrap_or(false);
    if clear && matches!(scope, Some(axum::Extension(BrowserTokenScope::ReadOnly))) {
        return structured_error(
            StatusCode::FORBIDDEN,
            "browser_readonly_forbidden",
            "只读浏览器凭证禁止清空网络日志",
        );
    }
    map_browser_result(host.network(body.tab_id.as_deref(), clear).await)
}

pub(crate) async fn api_browser_viewport(
    State(state): State<AppState>,
    Json(body): Json<BrowserSetViewportReq>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    let is_reset = body.reset.unwrap_or(false);
    let mode_norm = body
        .mode
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase());
    if let Some(ref m) = mode_norm {
        if m != "auto" && m != "fixed" {
            return browser_error_response(
                BrowserErrorCode::InvalidInput,
                "mode 仅支持 'auto' 或 'fixed'",
            );
        }
    }
    if !is_reset {
        if let Some(dpr) = body.device_scale_factor {
            if let Err(e) = validate_device_scale_factor(dpr) {
                return browser_error_response(BrowserErrorCode::InvalidInput, &e);
            }
        }
        let need_dims = mode_norm.as_deref() == Some("fixed")
            || body.width.is_some()
            || body.height.is_some();
        if need_dims {
            match (body.width, body.height) {
                (Some(w), Some(h)) => {
                    if let Err(e) = validate_viewport_dims(w, h) {
                        return browser_error_response(BrowserErrorCode::InvalidInput, &e);
                    }
                }
                _ => {
                    return browser_error_response(
                        BrowserErrorCode::InvalidInput,
                        "fixed 视口模式需要同时提供 width 与 height",
                    );
                }
            }
        }
    }
    map_browser_result(host.set_viewport(body).await)
}

pub(crate) async fn api_browser_screenshot(
    State(state): State<AppState>,
    Json(body): Json<BrowserScreenshotReq>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    if let Some(dpr) = body.device_scale_factor {
        if let Err(e) = validate_device_scale_factor(dpr) {
            return browser_error_response(BrowserErrorCode::InvalidInput, &e);
        }
    }
    if body.width.is_some() || body.height.is_some() {
        match (body.width, body.height) {
            (Some(w), Some(h)) => {
                if let Err(e) = validate_viewport_dims(w, h) {
                    return browser_error_response(BrowserErrorCode::InvalidInput, &e);
                }
            }
            _ => {
                return browser_error_response(
                    BrowserErrorCode::InvalidInput,
                    "离屏截图需要同时提供 width 与 height",
                );
            }
        }
    }
    map_browser_result(host.screenshot(body).await)
}

pub(crate) async fn api_browser_panel(
    State(state): State<AppState>,
    scope: Option<axum::Extension<BrowserTokenScope>>,
    Json(body): Json<PanelVisibilityBody>,
) -> Response {
    let host = match require_browser(&state) {
        Ok(h) => h,
        Err(r) => return r,
    };
    if !body.visible && matches!(scope, Some(axum::Extension(BrowserTokenScope::ReadOnly))) {
        return structured_error(
            StatusCode::FORBIDDEN,
            "browser_readonly_forbidden",
            "只读浏览器凭证禁止隐藏浏览器面板",
        );
    }
    map_browser_result(
        host.set_panel_visibility_for_plugin(
            body.visible,
            body.tab_id.as_deref(),
            body.plugin_id.as_deref(),
        )
        .await,
    )
}

pub(crate) async fn api_browser_get_capture(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    if !is_valid_capture_filename(&filename) {
        return structured_error(
            StatusCode::BAD_REQUEST,
            "invalid_capture_filename",
            "非法的截图文件名",
        );
    }
    let root = state.data_dir.join("runs").join("browser_captures");
    let Ok(canon_root) = std::fs::canonicalize(&root) else {
        return structured_error(StatusCode::NOT_FOUND, "not_found", "Capture not found");
    };
    let candidate = root.join(filename.trim());
    let Ok(canon_target) = std::fs::canonicalize(&candidate) else {
        return structured_error(StatusCode::NOT_FOUND, "not_found", "Capture not found");
    };
    if !canon_target.starts_with(&canon_root) || !canon_target.is_file() {
        return structured_error(StatusCode::NOT_FOUND, "not_found", "Capture not found");
    }
    match tokio::fs::read(&canon_target).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/png"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "Failed to read browser capture",
        ),
    }
}
