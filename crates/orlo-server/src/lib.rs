//! Orlo in-process Axum HTTP + SSE server (Batch 5a).
//!
//! Serves migrated native routes directly from `orlo-core`, enforces Bearer / `?token=` auth
//! and localhost-only CORS, hosts static SPA assets, broadcasts global SSE events (including
//! cross-process SQLite `PRAGMA data_version` notifications), and transparently reverse-proxies
//! unmigrated `/api/*` routes (including streaming SSE) to an optional lazy Python Sidecar.

use orlo_core::acp::{
    self, AcpProviderError, AcpProviderPatchInput, AcpProviderUpsertInput, NativeAcpManager,
};
use orlo_core::auth::{self, AuthError};
use orlo_core::bots::{self, BotConfig, BotManager};
use orlo_core::copilot::{CopilotError, StudioCopilotManager};
use orlo_core::engine::{EngineError, RunEngine};
use orlo_core::git::{self, AddProjectOpts, GitError};
use orlo_core::ir::{self, CreateWorkflowInput, IrError};
use orlo_core::mcp::{
    self, ExternalPluginImportInput, ExternalPluginPatchInput, ExternalPluginUpsertInput, McpError,
    McpServerPatchInput, McpServerUpsertInput, PluginProbeManager,
};
use orlo_core::memory::{
    self, AgentExtractRequest, MemoryCreateInput, MemorySearchInput, MemoryUpdateInput,
};
use orlo_core::orchestrator::{DelegateRequest, OrchestratorError, OrchestratorManager};
use orlo_core::paths::get_web_dist_dir;
use orlo_core::settings::{self, NotifierManager};
use orlo_core::skills;
use orlo_core::store::DbVersionWatcher;
use orlo_core::supervisor::{CreateThreadOpts, SupervisorError, SupervisorManager};
use orlo_core::swarm::{SpawnParams, SwarmEngine};
use orlo_core::themes;
use orlo_core::tool_packs::{self, EffectiveToolSet, ResolveToolPacksInput, ToolPack, ToolPackError};
use orlo_core::usage::UsageQuotaRegistry;
use orlo_core::{services, store, workflows};
use axum::body::{to_bytes, Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{any, delete, get, patch, post, put};
use axum::{Json, Router};
use futures_util::stream::{self, Stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, watch};
use tower_http::cors::{AllowHeaders, AllowMethods, AllowOrigin, CorsLayer};

#[derive(Debug, Clone)]
pub struct UpstreamTarget {
    pub base_url: String,
    pub token: Option<String>,
}

/// Resolves the optional upstream Python Sidecar for unmigrated routes.
/// Returning `Ok(None)` signals `sidecar_mode = off` (server replies with `503 sidecar_disabled`).
pub trait UpstreamResolver: Send + Sync {
    fn resolve(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<Option<UpstreamTarget>, String>> + Send + '_>>;
}

/// Fixed upstream resolver used by `orlo-cli` and tests.
pub struct StaticUpstream(pub Option<UpstreamTarget>);

impl UpstreamResolver for StaticUpstream {
    fn resolve(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<Option<UpstreamTarget>, String>> + Send + '_>> {
        let target = self.0.clone();
        Box::pin(async move { Ok(target) })
    }
}

pub struct ServerConfig {
    pub data_dir: PathBuf,
    pub access_token: Option<String>,
    pub upstream: Arc<dyn UpstreamResolver>,
    pub web_dist_dir: Option<PathBuf>,
    pub acp_manager: Option<Arc<NativeAcpManager>>,
    pub supervisor: Option<Arc<SupervisorManager>>,
}

#[derive(Clone)]
pub struct AppState {
    pub data_dir: PathBuf,
    pub web_dist_dir: PathBuf,
    pub access_token: String,
    pub upstream: Arc<dyn UpstreamResolver>,
    pub http_client: reqwest::Client,
    pub events_tx: broadcast::Sender<Value>,
    pub started_at_unix: f64,
    pub started_instant: Instant,
    pub acp_manager: Arc<NativeAcpManager>,
    pub supervisor: Arc<SupervisorManager>,
    pub engine: Arc<RunEngine>,
    pub swarm: Arc<SwarmEngine>,
    pub bots: Arc<BotManager>,
    pub orchestrator: Arc<OrchestratorManager>,
    pub copilot: Arc<StudioCopilotManager>,
    pub notifier: Arc<NotifierManager>,
    pub plugin_probes: Arc<PluginProbeManager>,
    pub plugin_bridges: Arc<mcp::PluginBridgePool>,
    pub usage_registry: Arc<UsageQuotaRegistry>,
    pub cli_probe_cache: Arc<StdMutex<Option<Value>>>,
}

pub struct ServerHandle {
    pub local_addr: SocketAddr,
    pub token: String,
    shutdown_tx: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl ServerHandle {
    pub fn base_url(&self) -> String {
        format!("http://{}", self.local_addr)
    }

    pub fn signal_shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.task.await;
    }
}

/// Synchronously binds a non-blocking TCP listener so Tauri `setup()` knows the port before returning.
pub fn bind_sync(addr: SocketAddr) -> io::Result<(std::net::TcpListener, SocketAddr)> {
    let listener = std::net::TcpListener::bind(addr)?;
    listener.set_nonblocking(true)?;
    let bound = listener.local_addr()?;
    Ok((listener, bound))
}

fn structured_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let msg = message.into();
    (
        status,
        Json(json!({
            "error": msg,
            "code": code,
            "detail": msg,
            "stderr_tail": "",
            "exit_code": Value::Null,
        })),
    )
        .into_response()
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let max_len = ab.len().max(bb.len());
    let mut diff: u8 = (ab.len() ^ bb.len()) as u8;
    for i in 0..max_len {
        let x = ab.get(i).copied().unwrap_or(0);
        let y = bb.get(i).copied().unwrap_or(0);
        diff |= x ^ y;
    }
    diff == 0 && ab.len() == bb.len()
}

fn is_allowed_origin(origin: &str) -> bool {
    let low = origin.trim().to_ascii_lowercase();
    let rest = if let Some(r) = low.strip_prefix("http://") {
        r
    } else if let Some(r) = low.strip_prefix("https://") {
        r
    } else if let Some(r) = low.strip_prefix("tauri://") {
        r
    } else {
        return false;
    };
    let host_port = rest.split('/').next().unwrap_or("");
    let host = if let Some((h, port_str)) = host_port.rsplit_once(':') {
        if port_str.is_empty() || !port_str.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
        h
    } else {
        host_port
    };
    matches!(host, "localhost" | "127.0.0.1" | "tauri.localhost")
}

fn extract_query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next()?;
        if k == key {
            let v = it.next().unwrap_or("");
            return Some(percent_decode_simple(v));
        }
    }
    None
}

fn percent_decode_simple(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

async fn auth_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    if state.access_token.is_empty() {
        return next.run(req).await;
    }
    let method = req.method();
    let path = req.uri().path();
    if method == Method::OPTIONS
        || !path.starts_with("/api/")
        || path.starts_with("/api/webhooks/")
    {
        return next.run(req).await;
    }

    let bearer = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            let low = s.to_ascii_lowercase();
            if low.starts_with("bearer ") {
                Some(s[7..].trim().to_string())
            } else {
                None
            }
        })
        .unwrap_or_default();
    let q_tok = extract_query_param(req.uri().query(), "token")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let provided = if !bearer.is_empty() { bearer } else { q_tok };

    if provided.is_empty() || !constant_time_eq(&provided, &state.access_token) {
        return structured_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Unauthorized: invalid or missing access token",
        );
    }
    next.run(req).await
}

fn content_type_for_path(p: &Path) -> &'static str {
    match p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "map" => "application/json",
        _ => "application/octet-stream",
    }
}

async fn serve_index(State(state): State<AppState>) -> Response {
    let dist_index = state.web_dist_dir.join("index.html");
    let fallback_index = state.data_dir.join("runtime").join("web").join("index.html");
    let target = if dist_index.is_file() {
        dist_index
    } else {
        fallback_index
    };
    match tokio::fs::read_to_string(&target).await {
        Ok(html) => (
            [(header::CACHE_CONTROL, "no-cache")],
            Html(html),
        )
            .into_response(),
        Err(_) => structured_error(
            StatusCode::NOT_FOUND,
            "web_dist_missing",
            "Frontend bundle index.html not found",
        ),
    }
}

async fn serve_asset(
    State(state): State<AppState>,
    AxumPath(asset_path): AxumPath<String>,
) -> Response {
    if asset_path.contains("..") || asset_path.starts_with('/') || asset_path.starts_with('\\') {
        return structured_error(StatusCode::NOT_FOUND, "not_found", "Asset not found");
    }
    let assets_root = state.web_dist_dir.join("assets");
    let Ok(canon_root) = std::fs::canonicalize(&assets_root) else {
        return structured_error(StatusCode::NOT_FOUND, "not_found", "Assets dir not found");
    };
    let candidate = assets_root.join(&asset_path);
    let Ok(canon_target) = std::fs::canonicalize(&candidate) else {
        return structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Asset not found: {}", asset_path),
        );
    };
    if !canon_target.starts_with(&canon_root) || !canon_target.is_file() {
        return structured_error(StatusCode::NOT_FOUND, "not_found", "Asset not found");
    }
    match tokio::fs::read(&canon_target).await {
        Ok(data) => {
            let ct = content_type_for_path(&canon_target);
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, ct),
                    (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
                ],
                data,
            )
                .into_response()
        }
        Err(_) => structured_error(StatusCode::NOT_FOUND, "not_found", "Failed to read asset"),
    }
}

async fn serve_favicon() -> StatusCode {
    StatusCode::NO_CONTENT
}

async fn api_health() -> Json<Value> {
    Json(json!({ "status": "ok", "engine": "rust-native" }))
}

#[derive(Deserialize, Default)]
struct OverviewQuery {
    probe: Option<bool>,
}

async fn api_overview(
    State(state): State<AppState>,
    Query(q): Query<OverviewQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let mut val = match tokio::task::spawn_blocking(move || workflows::get_native_overview(&dir)).await {
        Ok(v) => v,
        Err(e) => {
            return structured_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                e.to_string(),
            );
        }
    };
    let inbox_count = build_inbox_items(&state).await.len();
    if let Some(obj) = val.as_object_mut() {
        obj.insert("inbox_count".to_string(), json!(inbox_count));
    }
    if q.probe.unwrap_or(false) {
        let probed = state
            .plugin_probes
            .probe_plugins(&state.data_dir, true, false)
            .await;
        if let Some(obj) = val.as_object_mut() {
            obj.insert("plugins".to_string(), Value::Array(probed));
        }
    }
    Json(val).into_response()
}

fn git_err_resp(err: GitError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    structured_error(status, err.code, err.message)
}

fn mcp_err_resp(err: McpError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    structured_error(status, err.code, err.message)
}

fn tool_pack_err_resp(err: ToolPackError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    structured_error(status, err.code, err.message)
}

async fn api_add_project(
    State(state): State<AppState>,
    Json(body): Json<AddProjectOpts>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || git::add_project(&dir, body)).await {
        Ok(Ok(project)) => Json(json!({ "ok": true, "project": project })).into_response(),
        Ok(Err(e)) => git_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_list_worktrees(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> Response {
    match git::list_worktrees(&state.data_dir, &project_id).await {
        Ok(wts) => Json(json!({ "project_id": project_id, "worktrees": wts })).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize)]
struct CreateWorktreeBody {
    task_name: String,
    #[serde(default)]
    base_ref: Option<String>,
}

async fn api_create_worktree(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<CreateWorktreeBody>,
) -> Response {
    match git::create_worktree(
        &state.data_dir,
        &project_id,
        &body.task_name,
        body.base_ref.as_deref(),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize)]
struct DeleteWorktreeQuery {
    worktree_path: String,
    #[serde(default)]
    force: bool,
}

async fn api_delete_worktree(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<DeleteWorktreeQuery>,
) -> Response {
    match git::remove_worktree(&state.data_dir, &project_id, &q.worktree_path, q.force).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct WorktreeQuery {
    worktree_path: Option<String>,
}

async fn api_get_project_diff(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<WorktreeQuery>,
) -> Response {
    match git::get_diff(
        &state.data_dir,
        &project_id,
        q.worktree_path.as_deref(),
        40_000,
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

async fn api_list_project_diff_files(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<WorktreeQuery>,
) -> Response {
    match git::list_diff_files(&state.data_dir, &project_id, q.worktree_path.as_deref()).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize)]
struct DiffFileQuery {
    path: String,
    #[serde(default)]
    worktree_path: Option<String>,
}

async fn api_get_project_diff_file(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<DiffFileQuery>,
) -> Response {
    match git::get_file_diff(
        &state.data_dir,
        &project_id,
        &q.path,
        q.worktree_path.as_deref(),
        500 * 1024,
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize)]
struct RevertDiffBody {
    path: String,
    #[serde(default)]
    worktree_path: Option<String>,
}

async fn api_revert_project_diff_file(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<RevertDiffBody>,
) -> Response {
    match git::revert_file(
        &state.data_dir,
        &project_id,
        &body.path,
        body.worktree_path.as_deref(),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

async fn api_run_quick_action(
    State(state): State<AppState>,
    AxumPath((project_id, action_id)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    let raw = match to_bytes(req.into_body(), 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => {
            return structured_error(StatusCode::PAYLOAD_TOO_LARGE, "body_read_error", e.to_string());
        }
    };
    let wt_path = if raw.is_empty() {
        None
    } else {
        serde_json::from_slice::<Value>(&raw)
            .ok()
            .and_then(|v| {
                v.get("worktree_path")
                    .and_then(|s| s.as_str())
                    .map(String::from)
            })
    };
    match git::run_quick_action(
        &state.data_dir,
        &project_id,
        &action_id,
        wt_path.as_deref(),
        60,
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

async fn api_download_logs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    let log_path = match tokio::task::spawn_blocking(move || settings::ensure_log_file(&dir)).await {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => {
            return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "log_error", e);
        }
        Err(e) => {
            return structured_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                e.to_string(),
            );
        }
    };
    match tokio::fs::read(&log_path).await {
        Ok(data) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
                (
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"orlo.log\"",
                ),
            ],
            data,
        )
            .into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "log_error", e.to_string()),
    }
}

async fn api_diagnostics_env(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        json!({
            "paths": settings::describe_paths(&dir),
            "env": settings::probe_env(&dir, settings::DIAGNOSTICS_TOOLS),
        })
    })
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct SettingsQuery {
    refresh: Option<bool>,
}

async fn api_get_settings(
    State(state): State<AppState>,
    Query(q): Query<SettingsQuery>,
) -> Response {
    let providers = state
        .supervisor
        .list_providers()
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let dir = state.data_dir.clone();
    let notifier = state.notifier.clone();
    let cache = state.cli_probe_cache.clone();
    let refresh = q.refresh.unwrap_or(false);
    match tokio::task::spawn_blocking(move || {
        settings::get_settings(&dir, &providers, &notifier, &cache, refresh)
    })
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_update_settings(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Response {
    let providers = state
        .supervisor
        .list_providers()
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let dir = state.data_dir.clone();
    let notifier = state.notifier.clone();
    let cache = state.cli_probe_cache.clone();
    match tokio::task::spawn_blocking(move || {
        settings::update_settings(&dir, &payload, &providers, &notifier, &cache)
    })
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct OpenDirBody {
    target: Option<String>,
}

async fn api_open_local_dir(
    State(state): State<AppState>,
    Json(body): Json<OpenDirBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let target = body.target.unwrap_or_else(|| "data".to_string());
    match tokio::task::spawn_blocking(move || settings::open_local_dir(&dir, &target)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "open_dir_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct NotifHistoryQuery {
    limit: Option<usize>,
}

async fn api_notifications_history(
    State(state): State<AppState>,
    Query(q): Query<NotifHistoryQuery>,
) -> Response {
    let channels = state.notifier.load_channels();
    let history = state.notifier.list_history(q.limit.unwrap_or(30));
    Json(json!({ "channels": channels, "history": history })).into_response()
}

async fn api_notifications_test(State(state): State<AppState>) -> Response {
    let rec = state
        .notifier
        .notify(
            "bot_succeeded",
            "Workflow Workbench 通知测试",
            "通知通道已连通，后续 L2 审批与 Bot 告警将通过此通道推送。",
            Some("http://127.0.0.1:8765/#inbox"),
            None,
        )
        .await;
    Json(rec).into_response()
}

#[derive(Deserialize, Default)]
struct InternalNotifyBody {
    event_type: Option<String>,
    #[serde(default)]
    payload: Value,
}

async fn api_internal_notify(
    State(state): State<AppState>,
    Json(body): Json<InternalNotifyBody>,
) -> Response {
    let event_type = body
        .event_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("external_db_changed");
    let mut event_obj = body
        .payload
        .as_object()
        .cloned()
        .unwrap_or_default();
    event_obj.insert("type".to_string(), json!(event_type));
    let _ = state.events_tx.send(Value::Object(event_obj));
    Json(json!({ "ok": true })).into_response()
}

#[derive(Deserialize, Default)]
struct PluginsQuery {
    probe: Option<bool>,
}

async fn api_list_plugins(
    State(state): State<AppState>,
    Query(q): Query<PluginsQuery>,
) -> Response {
    let do_probe = q.probe.unwrap_or(true);
    let plugins = state
        .plugin_probes
        .probe_plugins(&state.data_dir, do_probe, !do_probe)
        .await;
    let dir = state.data_dir.clone();
    let recent_calls =
        tokio::task::spawn_blocking(move || store::list_recent_tool_calls(&dir, 40))
            .await
            .unwrap_or_default();
    Json(json!({ "plugins": plugins, "recent_calls": recent_calls })).into_response()
}

async fn api_upsert_plugin(
    State(state): State<AppState>,
    Json(body): Json<ExternalPluginUpsertInput>,
) -> Response {
    let dir = state.data_dir.clone();
    let res = tokio::task::spawn_blocking(move || mcp::upsert_external_plugin(&dir, body)).await;
    match res {
        Ok(Ok(tool_id)) => {
            state.plugin_probes.invalidate_cache().await;
            let plugins = state
                .plugin_probes
                .probe_plugins(&state.data_dir, false, false)
                .await;
            let _ = state.events_tx.send(json!({
                "type": "run_updated",
                "source": "plugin_upserted",
                "tool_id": tool_id,
            }));
            Json(json!({ "ok": true, "tool_id": tool_id, "plugins": plugins })).into_response()
        }
        Ok(Err(e)) => mcp_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_import_plugins(
    State(state): State<AppState>,
    Json(body): Json<ExternalPluginImportInput>,
) -> Response {
    let dir = state.data_dir.clone();
    let res = tokio::task::spawn_blocking(move || mcp::import_external_plugins(&dir, body)).await;
    match res {
        Ok(Ok(imported_ids)) => {
            state.plugin_probes.invalidate_cache().await;
            let plugins = state
                .plugin_probes
                .probe_plugins(&state.data_dir, false, false)
                .await;
            let _ = state.events_tx.send(json!({
                "type": "run_updated",
                "source": "plugins_imported",
                "imported_ids": imported_ids,
            }));
            Json(json!({
                "ok": true,
                "imported_ids": imported_ids,
                "plugins": plugins,
            }))
            .into_response()
        }
        Ok(Err(e)) => mcp_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_patch_plugin(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    Json(body): Json<ExternalPluginPatchInput>,
) -> Response {
    let dir = state.data_dir.clone();
    let tid = tool_id.clone();
    let res = tokio::task::spawn_blocking(move || mcp::patch_external_plugin(&dir, &tid, body)).await;
    match res {
        Ok(Ok(updated_id)) => {
            state.plugin_probes.invalidate_cache().await;
            let plugins = state
                .plugin_probes
                .probe_plugins(&state.data_dir, false, false)
                .await;
            let _ = state.events_tx.send(json!({
                "type": "run_updated",
                "source": "plugin_patched",
                "tool_id": updated_id,
            }));
            Json(json!({ "ok": true, "tool_id": updated_id, "plugins": plugins })).into_response()
        }
        Ok(Err(e)) => mcp_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_delete_plugin(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let tid = tool_id.clone();
    let res = tokio::task::spawn_blocking(move || mcp::delete_external_plugin(&dir, &tid)).await;
    match res {
        Ok(Ok(())) => {
            state.plugin_probes.invalidate_cache().await;
            let plugins = state
                .plugin_probes
                .probe_plugins(&state.data_dir, false, false)
                .await;
            let _ = state.events_tx.send(json!({
                "type": "run_updated",
                "source": "plugin_deleted",
                "tool_id": tool_id,
            }));
            Json(json!({ "ok": true, "tool_id": tool_id, "plugins": plugins })).into_response()
        }
        Ok(Err(e)) => mcp_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_start_serialkit(State(state): State<AppState>) -> Response {
    match state.plugin_probes.start_serialkit_hub(&state.data_dir).await {
        Ok(val) => {
            let _ = state.events_tx.send(json!({
                "type": "run_updated",
                "source": "serialkit_started",
            }));
            Json(val).into_response()
        }
        Err(e) => mcp_err_resp(e),
    }
}

async fn proxy_plugin_request(state: &AppState, tool_id: String, subpath: String, req: Request) -> Response {
    let dir = state.data_dir.clone();
    let tid = tool_id.clone();
    let resolved = tokio::task::spawn_blocking(move || mcp::resolve_plugin_proxy_base(&dir, &tid))
        .await
        .ok()
        .flatten();
    let Some(base_url) = resolved else {
        return structured_error(
            StatusCode::NOT_FOUND,
            "plugin_proxy_unavailable",
            format!("Plugin '{}' is not enabled or has no local HTTP endpoint configured", tool_id),
        );
    };
    let forward_path = if subpath.is_empty() {
        "/".to_string()
    } else if subpath.starts_with('/') {
        subpath
    } else {
        format!("/{}", subpath)
    };
    let query = req.uri().query().map(String::from);
    let method = req.method().clone();
    let headers = req.headers().clone();
    let body = req.into_body();
    let target = UpstreamTarget {
        base_url,
        token: None,
    };
    forward_to_upstream(state, &target, method, &forward_path, query.as_deref(), &headers, body).await
}

async fn api_plugin_proxy_root(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    req: Request,
) -> Response {
    proxy_plugin_request(&state, tool_id, String::new(), req).await
}

async fn api_plugin_proxy(
    State(state): State<AppState>,
    AxumPath((tool_id, subpath)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    proxy_plugin_request(&state, tool_id, subpath, req).await
}

async fn api_plugin_bridge(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    match state.plugin_bridges.invoke(&state.data_dir, &tool_id, body).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => mcp_err_resp(e),
    }
}

async fn api_plugin_client_js(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let tid = tool_id.clone();
    let script_path = tokio::task::spawn_blocking(move || mcp::resolve_plugin_client_script(&dir, &tid))
        .await
        .ok()
        .flatten();
    let Some(path) = script_path else {
        return structured_error(
            StatusCode::NOT_FOUND,
            "client_script_not_found",
            format!("Plugin '{}' has no client.js bundle available", tool_id),
        );
    };
    match tokio::fs::read(&path).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/javascript; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "read_failed",
            format!("Failed to read plugin client bundle: {}", e),
        ),
    }
}

#[derive(Deserialize)]
struct DshConfigQuery {
    refresh: Option<String>,
    workspace: Option<String>,
}

async fn api_plugin_dsh_config(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    Query(q): Query<DshConfigQuery>,
) -> Response {
    if q.refresh.as_deref() == Some("1") || q.refresh.as_deref() == Some("true") {
        state.plugin_bridges.reset(&tool_id).await;
    }
    let workspace = q
        .workspace
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            let projects_val = store::list_projects(&state.data_dir);
            projects_val
                .get("projects")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
                .and_then(|p| p.get("path"))
                .and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| state.data_dir.to_string_lossy().to_string())
        });
    let folder_ok = Path::new(&workspace).is_dir();
    let ping = state
        .plugin_bridges
        .invoke(&state.data_dir, &tool_id, json!({ "action": "ping" }))
        .await;
    match ping {
        Ok(val) => Json(json!({
            "ok": true,
            "defaultFolder": workspace,
            "workspace": workspace,
            "folderOk": folder_ok,
            "python": val.get("python").cloned().unwrap_or_else(|| json!("python")),
            "pythonOk": true,
            "pillowOk": val.get("pillow").and_then(|v| v.as_bool()).unwrap_or(false),
            "canAutoInstallPython": false,
            "platform": std::env::consts::OS,
            "engine": val.get("engine").cloned().unwrap_or_else(|| json!("bridge")),
        }))
        .into_response(),
        Err(e) => Json(json!({
            "ok": true,
            "defaultFolder": workspace,
            "workspace": workspace,
            "folderOk": folder_ok,
            "python": "",
            "pythonOk": false,
            "pillowOk": false,
            "canAutoInstallPython": false,
            "platform": std::env::consts::OS,
            "engine": "offline",
            "error": e.message,
        }))
        .into_response(),
    }
}

async fn api_plugin_dsh_agent_get(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
) -> Response {
    let enabled = state.plugin_bridges.get_agent_enabled(&tool_id).await;
    Json(json!({
        "ok": true,
        "enabled": enabled,
        "linked": true,
    }))
    .into_response()
}

async fn api_plugin_dsh_agent_post(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let next = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let enabled = state.plugin_bridges.set_agent_enabled(&tool_id, next).await;
    Json(json!({
        "ok": true,
        "enabled": enabled,
        "linked": true,
    }))
    .into_response()
}

async fn api_plugin_dsh_op(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    match state.plugin_bridges.invoke(&state.data_dir, &tool_id, body).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => mcp_err_resp(e),
    }
}

async fn api_plugin_dsh_fallback(
    State(state): State<AppState>,
    AxumPath((tool_id, subpath)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    proxy_plugin_request(&state, tool_id, subpath, req).await
}

async fn api_list_mcp_servers(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || mcp::load_mcp_servers(&dir)).await {
        Ok(servers) => Json(json!({ "servers": servers })).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize)]
struct McpImportBody {
    json: String,
}

async fn api_import_mcp_servers(
    State(state): State<AppState>,
    Json(body): Json<McpImportBody>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || mcp::import_mcp_servers(&dir, &body.json)).await {
        Ok(Ok((imported_names, servers))) => Json(json!({
            "ok": true,
            "imported_names": imported_names,
            "servers": servers,
        }))
        .into_response(),
        Ok(Err(e)) => mcp_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_upsert_mcp_server(
    State(state): State<AppState>,
    Json(body): Json<McpServerUpsertInput>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || mcp::upsert_mcp_server(&dir, body)).await {
        Ok(Ok(servers)) => Json(json!({ "ok": true, "servers": servers })).into_response(),
        Ok(Err(e)) => mcp_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_patch_mcp_server(
    State(state): State<AppState>,
    AxumPath(name): AxumPath<String>,
    Json(body): Json<McpServerPatchInput>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || mcp::patch_mcp_server(&dir, &name, body)).await {
        Ok(Ok(servers)) => Json(json!({ "ok": true, "servers": servers })).into_response(),
        Ok(Err(e)) => mcp_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_delete_mcp_server(
    State(state): State<AppState>,
    AxumPath(name): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || mcp::delete_mcp_server(&dir, &name)).await {
        Ok(Ok(servers)) => Json(json!({ "ok": true, "servers": servers })).into_response(),
        Ok(Err(e)) => mcp_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_list_tool_packs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || tool_packs::list_packs(&dir)).await {
        Ok(packs) => Json(json!({ "packs": packs })).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_create_tool_pack(
    State(state): State<AppState>,
    Json(pack): Json<ToolPack>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || tool_packs::upsert_pack(&dir, pack)).await {
        Ok(Ok(saved)) => Json(json!({ "ok": true, "pack": saved })).into_response(),
        Ok(Err(e)) => tool_pack_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_patch_tool_pack(
    State(state): State<AppState>,
    AxumPath(pack_id): AxumPath<String>,
    Json(patch): Json<Value>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || tool_packs::update_pack(&dir, &pack_id, &patch)).await {
        Ok(Ok(updated)) => Json(json!({ "ok": true, "pack": updated })).into_response(),
        Ok(Err(e)) => tool_pack_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_delete_tool_pack(
    State(state): State<AppState>,
    AxumPath(pack_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let pid_copy = pack_id.clone();
    match tokio::task::spawn_blocking(move || tool_packs::delete_pack(&dir, &pid_copy)).await {
        Ok(Ok(true)) => Json(json!({ "ok": true })).into_response(),
        Ok(Ok(false)) => structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("未找到工具包: {}", pack_id),
        ),
        Ok(Err(e)) => tool_pack_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_resolve_tool_packs(
    State(state): State<AppState>,
    Json(input): Json<ResolveToolPacksInput>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || tool_packs::resolve_effective_tools(&dir, &input, None))
        .await
    {
        Ok(eff) => Json(eff).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct UsageQuotasQuery {
    refresh: Option<bool>,
}

async fn api_get_usage_quotas(
    State(state): State<AppState>,
    Query(q): Query<UsageQuotasQuery>,
) -> Response {
    let val = state
        .usage_registry
        .collect_all_quotas(q.refresh.unwrap_or(false))
        .await;
    Json(val).into_response()
}

async fn api_list_usage_providers(State(state): State<AppState>) -> Response {
    let providers = state.usage_registry.list_providers();
    Json(json!({
        "providers": providers,
        "push_endpoint": "/api/usage/quotas/push",
        "schema_example": {
            "provider_id": "agy",
            "label": "Gemini Models",
            "buckets": [
                { "id": "weekly", "label": "Weekly limit", "left_percent": 82, "reset_in": "3d 12h" },
                { "id": "5h", "label": "5h limit", "left_percent": 100, "reset_in": "4h 59m" }
            ]
        }
    }))
    .into_response()
}

async fn api_upsert_usage_provider(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Response {
    match state.usage_registry.upsert_provider(&payload).await {
        Ok(saved) => Json(json!({ "ok": true, "provider": saved })).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

async fn api_delete_usage_provider(
    State(state): State<AppState>,
    AxumPath(provider_id): AxumPath<String>,
) -> Response {
    if state.usage_registry.delete_provider(&provider_id).await {
        Json(json!({ "ok": true, "deleted": provider_id })).into_response()
    } else {
        structured_error(StatusCode::NOT_FOUND, "not_found", "provider not found")
    }
}

async fn api_test_usage_provider(
    State(state): State<AppState>,
    AxumPath(provider_id): AxumPath<String>,
) -> Response {
    let target = state
        .usage_registry
        .list_providers()
        .into_iter()
        .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(provider_id.as_str()));
    let Some(prov) = target else {
        return structured_error(StatusCode::NOT_FOUND, "not_found", "provider not found");
    };
    let groups = state.usage_registry.fetch_provider(&prov, true).await;
    Json(json!({ "ok": true, "groups": groups })).into_response()
}

async fn api_push_usage_quotas(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Response {
    if !payload.is_object() {
        return structured_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "JSON object required",
        );
    }
    let groups = state.usage_registry.push_quota_snapshot(&payload).await;
    Json(json!({ "ok": true, "groups": groups })).into_response()
}

async fn api_list_projects(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || store::list_projects(&dir)).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

/// Strictly validates that a transitional reverse-proxy upstream URL points only to loopback HTTP.
/// Rejects non-`http://` schemes, userinfo (`@`), paths/queries, whitespace, invalid ports, and remote hosts.
pub fn is_loopback_upstream(base_url: &str) -> bool {
    let trimmed = base_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return false;
    }
    let Some(rest) = trimmed.strip_prefix("http://") else {
        return false;
    };
    let rest = rest.trim_end_matches('/');
    if rest.is_empty() || rest.contains('@') || rest.contains('/') || rest.contains('?') || rest.contains('#') {
        return false;
    }
    let (host, port_opt) = if let Some(after_open) = rest.strip_prefix('[') {
        let Some((ipv6, tail)) = after_open.split_once(']') else {
            return false;
        };
        if ipv6 != "::1" {
            return false;
        }
        if tail.is_empty() {
            (ipv6, None)
        } else if let Some(p) = tail.strip_prefix(':') {
            (ipv6, Some(p))
        } else {
            return false;
        }
    } else if let Some((h, p)) = rest.rsplit_once(':') {
        (h, Some(p))
    } else {
        (rest, None)
    };
    if let Some(p) = port_opt {
        if p.is_empty() || p.parse::<u16>().ok().filter(|&n| n > 0).is_none() {
            return false;
        }
    }
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

fn is_safe_proxy_path(path: &str) -> bool {
    if !path.starts_with("/api/") {
        return false;
    }
    if path.contains('\\')
        || path.contains("//")
        || path.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return false;
    }
    !path.split('/').any(|seg| seg == "..")
}

fn strip_token_query(query: Option<&str>) -> Option<String> {
    let q = query?.trim();
    if q.is_empty() {
        return None;
    }
    let kept: Vec<&str> = q
        .split('&')
        .filter(|pair| {
            let key = pair.split('=').next().unwrap_or("");
            !key.is_empty() && !key.eq_ignore_ascii_case("token")
        })
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(kept.join("&"))
    }
}

fn supervisor_err_resp(err: SupervisorError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (
        status,
        Json(json!({
            "error": err.message,
            "code": err.code,
            "detail": err.message,
            "stderr_tail": err.stderr_tail,
            "exit_code": err.exit_code,
        })),
    )
        .into_response()
}

async fn maybe_proxy_run_session(
    state: &AppState,
    session_id: &str,
    method: Method,
    path: &str,
    query: Option<&str>,
    headers: &HeaderMap,
    body_bytes: Option<bytes::Bytes>,
) -> Option<Response> {
    if state.supervisor.is_live(session_id) || !state.supervisor.is_run_owned_in_db(session_id) {
        return None;
    }
    let Ok(Some(target)) = state.upstream.resolve().await else {
        return None;
    };
    let body = match body_bytes {
        Some(b) => Body::from(b),
        None => Body::empty(),
    };
    Some(forward_to_upstream(state, &target, method, path, query, headers, body).await)
}

#[derive(Deserialize, Default)]
struct ThreadsQuery {
    scope_kind: Option<String>,
    project_id: Option<String>,
    limit: Option<usize>,
}

async fn api_list_threads(
    State(state): State<AppState>,
    Query(q): Query<ThreadsQuery>,
) -> Response {
    let scope = q.scope_kind.unwrap_or_else(|| "thread".to_string());
    let limit = q.limit.unwrap_or(50);
    match state
        .supervisor
        .list_threads(Some(&scope), q.project_id.as_deref(), limit)
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct CreateThreadBody {
    provider_id: Option<String>,
    title: Option<String>,
    project_id: Option<String>,
    cwd: Option<String>,
    worktree_path: Option<String>,
    create_worktree_task: Option<String>,
    permission_policy: Option<String>,
    supervision_mode: Option<String>,
    initial_prompt: Option<String>,
    orchestrator_profile_id: Option<String>,
    #[serde(default)]
    disabled_mcp_servers: Option<Vec<String>>,
    #[serde(default)]
    attachments: Vec<orlo_core::supervisor::PromptAttachment>,
}

async fn api_create_thread(State(state): State<AppState>, req: Request) -> Response {
    let raw = match to_bytes(req.into_body(), 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => {
            return structured_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "body_read_error",
                format!("Failed to read request body: {}", e),
            );
        }
    };
    let parsed: CreateThreadBody = match serde_json::from_slice(&raw) {
        Ok(b) => b,
        Err(e) => {
            return structured_error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                format!("Invalid JSON payload: {}", e),
            );
        }
    };

    let mut cwd = parsed.cwd.clone();
    let mut wt_path = parsed.worktree_path.clone();
    if let Some(ref pid) = parsed.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let proj = match git::get_project(&state.data_dir, pid) {
            Ok(p) => p,
            Err(e) => return git_err_resp(e),
        };
        if cwd.as_deref().map(str::trim).unwrap_or("").is_empty() {
            cwd = proj
                .get("path")
                .and_then(|v| v.as_str())
                .map(String::from);
        }
        if let Some(task) = parsed
            .create_worktree_task
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if wt_path.as_deref().map(str::trim).unwrap_or("").is_empty() {
                match git::create_worktree(&state.data_dir, pid, task, None).await {
                    Ok(res) => {
                        wt_path = res.get("path").and_then(|v| v.as_str()).map(String::from);
                    }
                    Err(e) => return git_err_resp(e),
                }
            }
        }
    }

    let orch_profile_id = parsed
        .orchestrator_profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let real_sid = format!("thr_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let extra_preamble = orch_profile_id.as_deref().map(|pid| {
        state
            .orchestrator
            .build_orchestrator_preamble(Some(pid), &real_sid, 0)
    });

    match state
        .supervisor
        .create_thread_session(CreateThreadOpts {
            session_id: Some(real_sid.clone()),
            provider_id: parsed.provider_id,
            title: parsed.title,
            project_id: parsed.project_id,
            cwd,
            worktree_path: wt_path,
            permission_policy: parsed.permission_policy,
            supervision_mode: parsed.supervision_mode,
            scope_kind: Some("thread".to_string()),
            initial_prompt: parsed.initial_prompt,
            inject_memory: None,
            extra_preamble,
            disabled_mcp_servers: parsed.disabled_mcp_servers,
            attachments: parsed.attachments,
        })
        .await
    {
        Ok(val) => {
            if let Some(pid) = orch_profile_id.as_deref() {
                let _ = state.orchestrator.set_session_profile(&real_sid, pid);
            }
            Json(val).into_response()
        }
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize)]
struct RenameThreadBody {
    title: String,
}

async fn api_rename_thread(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<RenameThreadBody>,
) -> Response {
    match state.supervisor.rename_session(&session_id, &body.title).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

async fn api_delete_thread(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    match state.supervisor.delete_session(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

async fn api_list_providers(State(state): State<AppState>) -> Response {
    Json(state.supervisor.list_providers()).into_response()
}

fn acp_provider_err_resp(err: AcpProviderError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_REQUEST);
    structured_error(status, err.code, err.message)
}

async fn api_upsert_provider(
    State(state): State<AppState>,
    Json(body): Json<AcpProviderUpsertInput>,
) -> Response {
    let dir = state.data_dir.clone();
    let pid = body.provider_id.trim().to_string();
    match tokio::task::spawn_blocking(move || acp::upsert_provider(&dir, body)).await {
        Ok(Ok(payload)) => {
            state.supervisor.evict_provider_pool(&pid).await;
            let providers = payload.get("providers").cloned().unwrap_or_else(|| json!([]));
            Json(json!({ "ok": true, "provider_id": pid, "providers": providers })).into_response()
        }
        Ok(Err(e)) => acp_provider_err_resp(e),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            e.to_string(),
        ),
    }
}

async fn api_patch_provider(
    State(state): State<AppState>,
    AxumPath(provider_id): AxumPath<String>,
    Json(body): Json<AcpProviderPatchInput>,
) -> Response {
    let dir = state.data_dir.clone();
    let pid = provider_id.clone();
    match tokio::task::spawn_blocking(move || acp::patch_provider(&dir, &provider_id, body)).await {
        Ok(Ok(payload)) => {
            state.supervisor.evict_provider_pool(&pid).await;
            let providers = payload.get("providers").cloned().unwrap_or_else(|| json!([]));
            Json(json!({ "ok": true, "provider_id": pid, "providers": providers })).into_response()
        }
        Ok(Err(e)) => acp_provider_err_resp(e),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            e.to_string(),
        ),
    }
}

async fn api_delete_provider(
    State(state): State<AppState>,
    AxumPath(provider_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let pid = provider_id.clone();
    match tokio::task::spawn_blocking(move || acp::delete_provider(&dir, &provider_id)).await {
        Ok(Ok(payload)) => {
            state.supervisor.evict_provider_pool(&pid).await;
            let providers = payload.get("providers").cloned().unwrap_or_else(|| json!([]));
            Json(json!({ "ok": true, "provider_id": pid, "providers": providers })).into_response()
        }
        Ok(Err(e)) => acp_provider_err_resp(e),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            e.to_string(),
        ),
    }
}

async fn api_test_provider(
    State(state): State<AppState>,
    AxumPath(provider_id): AxumPath<String>,
) -> Response {
    Json(state.supervisor.test_provider(&provider_id).await).into_response()
}

async fn api_get_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::GET,
        &path,
        query.as_deref(),
        &headers,
        None,
    )
    .await
    {
        return resp;
    }
    match state.supervisor.get_session_detail(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize)]
struct SwitchProviderReq {
    provider_id: String,
}

async fn api_switch_supervisor_provider(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<SwitchProviderReq>,
) -> Response {
    match state
        .supervisor
        .switch_provider(&session_id, &body.provider_id)
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct EarlierEventsQuery {
    before_seq: Option<i64>,
    limit: Option<usize>,
}

async fn api_list_supervisor_session_events(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Query(q): Query<EarlierEventsQuery>,
) -> Response {
    let before_seq = q.before_seq.unwrap_or(i64::MAX);
    let limit = q.limit.unwrap_or(400).clamp(1, 1000);
    let sup = Arc::clone(&state.supervisor);
    match tokio::task::spawn_blocking(move || sup.list_earlier_events(&session_id, before_seq, limit))
        .await
    {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => supervisor_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_resume_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::POST,
        &path,
        query.as_deref(),
        &headers,
        None,
    )
    .await
    {
        return resp;
    }
    match state.supervisor.resume_session(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct UploadAttachmentQuery {
    filename: Option<String>,
}

async fn api_upload_chat_attachment(
    State(state): State<AppState>,
    Query(q): Query<UploadAttachmentQuery>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if bytes.is_empty() {
        return structured_error(StatusCode::BAD_REQUEST, "empty_upload", "上传图片不能为空");
    }
    let sup = Arc::clone(&state.supervisor);
    let fname = q
        .filename
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("image.png")
        .to_string();
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let data = bytes.to_vec();
    match tokio::task::spawn_blocking(move || {
        sup.save_chat_attachment(&fname, content_type.as_deref(), &data)
    })
    .await
    {
        Ok(Ok(att)) => Json(att).into_response(),
        Ok(Err(e)) => supervisor_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_get_chat_attachment(
    State(state): State<AppState>,
    AxumPath(stored_name): AxumPath<String>,
) -> Response {
    let (file_path, media) = match state.supervisor.resolve_chat_attachment(&stored_name) {
        Ok(pair) => pair,
        Err(e) => return supervisor_err_resp(e),
    };
    let bytes = match std::fs::read(&file_path) {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "io_error", e.to_string()),
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(media));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=86400"),
    );
    (StatusCode::OK, headers, bytes).into_response()
}

#[derive(Deserialize, Default)]
struct SupervisorPromptBody {
    #[serde(default)]
    text: String,
    step_id: Option<String>,
    refresh_snapshot: Option<bool>,
    #[serde(default)]
    attachments: Vec<orlo_core::supervisor::PromptAttachment>,
}

async fn api_prompt_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    let raw = match to_bytes(req.into_body(), 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::PAYLOAD_TOO_LARGE, "body_read_error", e.to_string()),
    };
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::POST,
        &path,
        query.as_deref(),
        &headers,
        Some(raw.clone()),
    )
    .await
    {
        return resp;
    }
    let body: SupervisorPromptBody = match serde_json::from_slice(&raw) {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::BAD_REQUEST, "bad_request", e.to_string()),
    };
    match state
        .supervisor
        .send_prompt_with_attachments(
            &session_id,
            &body.text,
            body.step_id.as_deref(),
            body.refresh_snapshot.unwrap_or(false),
            &body.attachments,
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

async fn api_cancel_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    let body_bytes = axum::body::to_bytes(req.into_body(), 16 * 1024)
        .await
        .unwrap_or_default();
    let force = if !body_bytes.is_empty() {
        serde_json::from_slice::<Value>(&body_bytes)
            .ok()
            .and_then(|v| v.get("force").and_then(|x| x.as_bool()))
            .unwrap_or(false)
    } else {
        query
            .as_deref()
            .map(|q| q.contains("force=true") || q.contains("force=1"))
            .unwrap_or(false)
    };
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::POST,
        &path,
        query.as_deref(),
        &headers,
        if body_bytes.is_empty() {
            None
        } else {
            Some(body_bytes)
        },
    )
    .await
    {
        return resp;
    }
    match state.supervisor.cancel_turn_with_options(&session_id, force).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct PermissionBody {
    option_id: Option<String>,
    cancelled: Option<bool>,
}

async fn api_resolve_supervisor_permission(
    State(state): State<AppState>,
    AxumPath((session_id, request_id)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    let raw = match to_bytes(req.into_body(), 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::PAYLOAD_TOO_LARGE, "body_read_error", e.to_string()),
    };
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::POST,
        &path,
        query.as_deref(),
        &headers,
        Some(raw.clone()),
    )
    .await
    {
        return resp;
    }
    let body: PermissionBody = match serde_json::from_slice(&raw) {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::BAD_REQUEST, "bad_request", e.to_string()),
    };
    match state
        .supervisor
        .resolve_permission(
            &session_id,
            &request_id,
            body.option_id.as_deref(),
            body.cancelled.unwrap_or(false),
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize)]
struct ConfigBody {
    config_id: String,
    value: String,
}

async fn api_set_supervisor_config(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    let raw = match to_bytes(req.into_body(), 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::PAYLOAD_TOO_LARGE, "body_read_error", e.to_string()),
    };
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::POST,
        &path,
        query.as_deref(),
        &headers,
        Some(raw.clone()),
    )
    .await
    {
        return resp;
    }
    let body: ConfigBody = match serde_json::from_slice(&raw) {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::BAD_REQUEST, "bad_request", e.to_string()),
    };
    match state
        .supervisor
        .set_config_option(&session_id, &body.config_id, &body.value)
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize)]
struct PolicyBody {
    permission_policy: String,
}

async fn api_set_supervisor_policy(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    let raw = match to_bytes(req.into_body(), 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::PAYLOAD_TOO_LARGE, "body_read_error", e.to_string()),
    };
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::POST,
        &path,
        query.as_deref(),
        &headers,
        Some(raw.clone()),
    )
    .await
    {
        return resp;
    }
    let body: PolicyBody = match serde_json::from_slice(&raw) {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::BAD_REQUEST, "bad_request", e.to_string()),
    };
    match state
        .supervisor
        .update_permission_policy(&session_id, &body.permission_policy)
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

async fn api_rewind_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    let raw = match to_bytes(req.into_body(), 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::PAYLOAD_TOO_LARGE, "body_read_error", e.to_string()),
    };
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::POST,
        &path,
        query.as_deref(),
        &headers,
        Some(raw.clone()),
    )
    .await
    {
        return resp;
    }
    let body: Value = serde_json::from_slice(&raw).unwrap_or_else(|_| json!({}));
    let from_seq = body.get("from_seq").and_then(|v| v.as_i64()).unwrap_or(0);
    match state.supervisor.rewind_session(&session_id, from_seq).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

async fn api_close_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::DELETE,
        &path,
        query.as_deref(),
        &headers,
        None,
    )
    .await
    {
        return resp;
    }
    match state.supervisor.close_session(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

async fn api_stream_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(String::from);
    let headers = req.headers().clone();
    if let Some(resp) = maybe_proxy_run_session(
        &state,
        &session_id,
        Method::GET,
        &path,
        query.as_deref(),
        &headers,
        None,
    )
    .await
    {
        return resp;
    }
    let detail = match state.supervisor.get_session_detail(&session_id).await {
        Ok(d) => d,
        Err(e) => return supervisor_err_resp(e),
    };
    let rx_opt = state.supervisor.subscribe_session(&session_id).await;
    let mut snap = detail.as_object().cloned().unwrap_or_default();
    snap.insert("type".to_string(), json!("snapshot"));
    let snap_val = Value::Object(snap);

    let initial = stream::once(async move {
        Ok::<Event, Infallible>(Event::default().data(snap_val.to_string()))
    });

    let tail_stream: std::pin::Pin<Box<dyn Stream<Item = Result<Event, Infallible>> + Send>> =
        if let Some(rx) = rx_opt {
            Box::pin(stream::unfold((rx, false), |(mut rx, done)| async move {
                if done {
                    return None;
                }
                loop {
                    match rx.recv().await {
                        Ok(val) => {
                            let is_closed = val.get("type").and_then(|t| t.as_str()) == Some("closed");
                            return Some((
                                Ok::<Event, Infallible>(Event::default().data(val.to_string())),
                                (rx, is_closed),
                            ));
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => return None,
                    }
                }
            }))
        } else {
            Box::pin(stream::once(async {
                Ok::<Event, Infallible>(Event::default().data(json!({ "type": "closed" }).to_string()))
            }))
        };

    let merged = futures_util::stream::select(initial, tail_stream);
    Sse::new(merged)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(20)).text("keepalive"))
        .into_response()
}

fn engine_err_resp(err: EngineError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    structured_error(status, err.code, err.message)
}

#[derive(Deserialize, Default)]
struct RunsQuery {
    limit: Option<usize>,
    offset: Option<usize>,
    status: Option<String>,
    workflow_id: Option<String>,
    search: Option<String>,
    summary: Option<bool>,
}

async fn api_list_runs(
    State(state): State<AppState>,
    Query(q): Query<RunsQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let limit = q.limit.unwrap_or(40).clamp(1, 200);
    let offset = q.offset.unwrap_or(0);
    let status = q.status.clone();
    let workflow_id = q.workflow_id.clone();
    let search = q.search.clone();
    if q.summary == Some(false) {
        match tokio::task::spawn_blocking(move || store::list_runs(&dir, limit, status.as_deref()))
            .await
        {
            Ok(Ok(runs)) => Json(Value::Array(
                runs.into_iter()
                    .filter_map(|r| serde_json::to_value(r).ok())
                    .collect(),
            ))
            .into_response(),
            Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
            Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
        }
    } else {
        match tokio::task::spawn_blocking(move || {
            store::list_run_summaries_filtered(&dir, limit.saturating_add(offset), search.as_deref())
        })
        .await
        {
            Ok(Ok(mut val)) => {
                if let Some(items) = val.get_mut("items").and_then(|v| v.as_array_mut()) {
                    items.retain(|it| {
                        let st_ok = status
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .map(|want| it.get("status").and_then(|v| v.as_str()) == Some(want))
                            .unwrap_or(true);
                        let wf_ok = workflow_id
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .map(|want| it.get("workflow_id").and_then(|v| v.as_str()) == Some(want))
                            .unwrap_or(true);
                        st_ok && wf_ok
                    });
                    let sliced: Vec<Value> = items.iter().skip(offset).take(limit).cloned().collect();
                    *items = sliced;
                }
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("limit".to_string(), json!(limit));
                    obj.insert("offset".to_string(), json!(offset));
                }
                Json(val).into_response()
            }
            Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
            Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
        }
    }
}

#[derive(Deserialize, Default)]
struct BackgroundQuery {
    background: Option<bool>,
}

#[derive(Deserialize)]
struct StartRunBody {
    workflow_id: String,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    background: Option<bool>,
    #[serde(default)]
    trigger_source: Option<String>,
}

async fn api_start_run(
    State(state): State<AppState>,
    Query(q): Query<BackgroundQuery>,
    Json(body): Json<StartRunBody>,
) -> Response {
    let run_async = q.background.unwrap_or(false) || body.background.unwrap_or(false);
    let trig = body.trigger_source.as_deref().unwrap_or("web");
    if run_async {
        let (run, _) = match state.engine.create_run_record(&body.workflow_id, body.params, trig) {
            Ok(pair) => pair,
            Err(e) => return engine_err_resp(e),
        };
        let eng = Arc::clone(&state.engine);
        let dir_evo = state.data_dir.clone();
        let rid = run.run_id.clone();
        tokio::spawn(async move {
            let res = eng.execute_run(&rid).await;
            if let Ok(done_run) = res {
                let evo_cfg = settings::load_harness_evolution_config(&dir_evo);
                let auto_on = evo_cfg.get("auto_enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                if auto_on {
                    let trig_mode = evo_cfg.get("trigger").and_then(|v| v.as_str()).unwrap_or("on_failure");
                    let should_run = match trig_mode {
                        "always" => matches!(done_run.status.as_str(), "SUCCEEDED" | "FAILED"),
                        _ => done_run.status == "FAILED",
                    };
                    if should_run {
                        let pid = evo_cfg
                            .get("provider_id")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from)
                            .or_else(|| eng.supervisor.resolve_default_provider_id(None).ok());
                        let vcmd = evo_cfg
                            .get("verifier_cmd")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from);
                        let opts = orlo_core::harness_evo::EvolveOptions {
                            mode: orlo_core::harness_evo::EvolveMode::Parallel,
                            k: 1,
                            provider_id: pid,
                            dry_run: false,
                            verifier_cmd: vcmd,
                            ..Default::default()
                        };
                        let _ = orlo_core::harness_evo::evolve_run(&eng, &rid, opts).await;
                    }
                }
            }
        });
        Json(serde_json::to_value(run).unwrap_or_else(|_| json!({}))).into_response()
    } else {
        match state
            .engine
            .start_and_execute(&body.workflow_id, body.params, trig)
            .await
        {
            Ok(run) => Json(serde_json::to_value(run).unwrap_or_else(|_| json!({}))).into_response(),
            Err(e) => engine_err_resp(e),
        }
    }
}

#[derive(Deserialize, Default)]
struct RunViewQuery {
    view: Option<String>,
}

async fn api_get_run(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Query(q): Query<RunViewQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let rid = run_id.clone();
    let rec = match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid)).await {
        Ok(Ok(Some(r))) => r,
        Ok(Ok(None)) => {
            return structured_error(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Run not found: {}", run_id),
            );
        }
        Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => {
            return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string());
        }
    };
    if q.view.as_deref() == Some("ai") {
        Json(state.engine.build_ai_view(&rec)).into_response()
    } else {
        Json(serde_json::to_value(rec).unwrap_or_else(|_| json!({}))).into_response()
    }
}

async fn api_delete_run(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
) -> Response {
    match state.engine.delete_run(&run_id) {
        Ok(true) => Json(json!({ "ok": true, "run_id": run_id })).into_response(),
        Ok(false) => structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Run not found: {}", run_id),
        ),
        Err(e) => engine_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct ApproveRunBody {
    #[serde(default = "default_true_bool")]
    approve: bool,
    #[serde(default)]
    decision: Option<String>,
    #[serde(default)]
    note: String,
    #[serde(default)]
    edited_data: Option<Value>,
    #[serde(default)]
    background: Option<bool>,
}

fn default_true_bool() -> bool {
    true
}

async fn api_approve_run(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Query(q): Query<BackgroundQuery>,
    Json(body): Json<ApproveRunBody>,
) -> Response {
    let run_async = q.background.unwrap_or(false) || body.background.unwrap_or(false);
    let eff_dec = body
        .decision
        .clone()
        .unwrap_or_else(|| if body.approve { "approve".to_string() } else { "reject".to_string() });
    if run_async && matches!(eff_dec.as_str(), "approve" | "rework") {
        let dir = state.data_dir.clone();
        let rid_c = run_id.clone();
        let existing = match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid_c)).await {
            Ok(Ok(Some(r))) => r,
            Ok(Ok(None)) => {
                return structured_error(StatusCode::NOT_FOUND, "not_found", format!("Run not found: {}", run_id));
            }
            Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
            Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
        };
        if existing.status != "WAITING_HUMAN" {
            return structured_error(
                StatusCode::CONFLICT,
                "conflict",
                format!("Run {} is not WAITING_HUMAN (current: {})", run_id, existing.status),
            );
        }
        let eng = Arc::clone(&state.engine);
        let note = body.note.clone();
        let edited = body.edited_data.clone();
        let dec = eff_dec.clone();
        tokio::spawn(async move {
            let _ = eng
                .approve_human_gate(&run_id, dec == "approve", Some(&dec), &note, edited, "human")
                .await;
        });
        let mut val = serde_json::to_value(existing).unwrap_or_else(|_| json!({}));
        if let Some(m) = val.as_object_mut() {
            m.insert("accepted_async".to_string(), json!(true));
        }
        return Json(val).into_response();
    }
    match state
        .engine
        .approve_human_gate(
            &run_id,
            eff_dec == "approve",
            Some(&eff_dec),
            &body.note,
            body.edited_data,
            "human",
        )
        .await
    {
        Ok(run) => Json(serde_json::to_value(run).unwrap_or_else(|_| json!({}))).into_response(),
        Err(e) => engine_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct RetryRunBody {
    #[serde(default)]
    param_patch: Option<serde_json::Map<String, Value>>,
    #[serde(default)]
    diagnosis: String,
    #[serde(default)]
    background: Option<bool>,
}

async fn api_retry_run(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Query(q): Query<BackgroundQuery>,
    Json(body): Json<RetryRunBody>,
) -> Response {
    let run_async = q.background.unwrap_or(false) || body.background.unwrap_or(false);
    if run_async {
        let dir = state.data_dir.clone();
        let rid_c = run_id.clone();
        let existing = match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid_c)).await {
            Ok(Ok(Some(r))) => r,
            Ok(Ok(None)) => {
                return structured_error(StatusCode::NOT_FOUND, "not_found", format!("Run not found: {}", run_id));
            }
            Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
            Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
        };
        if existing.status == "WAITING_HUMAN" {
            return structured_error(
                StatusCode::FORBIDDEN,
                "permission_denied",
                format!("Run {} is paused at an L2 human gate (WAITING_HUMAN). Use human approval instead.", run_id),
            );
        }
        let eng = Arc::clone(&state.engine);
        let patch = body.param_patch.clone();
        let diag = body.diagnosis.clone();
        tokio::spawn(async move {
            let _ = eng.resume_retry(&run_id, patch, &diag, "human_web").await;
        });
        let mut val = serde_json::to_value(existing).unwrap_or_else(|_| json!({}));
        if let Some(m) = val.as_object_mut() {
            m.insert("accepted_async".to_string(), json!(true));
        }
        return Json(val).into_response();
    }
    match state
        .engine
        .resume_retry(&run_id, body.param_patch, &body.diagnosis, "human_web")
        .await
    {
        Ok(run) => Json(serde_json::to_value(run).unwrap_or_else(|_| json!({}))).into_response(),
        Err(e) => engine_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct CancelRunBody {
    #[serde(default)]
    note: String,
}

async fn api_cancel_run(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    body: Option<Json<CancelRunBody>>,
) -> Response {
    let note = body.map(|b| b.0.note).unwrap_or_default();
    match state.engine.cancel_run(&run_id, &note) {
        Ok(run) => Json(serde_json::to_value(run).unwrap_or_else(|_| json!({}))).into_response(),
        Err(e) => engine_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct RerunFromStepBody {
    #[serde(default)]
    param_patch: Option<serde_json::Map<String, Value>>,
    #[serde(default)]
    note: String,
    #[serde(default)]
    background: Option<bool>,
}

async fn api_rerun_from_step(
    State(state): State<AppState>,
    AxumPath((run_id, step_id)): AxumPath<(String, String)>,
    Query(q): Query<BackgroundQuery>,
    Json(body): Json<RerunFromStepBody>,
) -> Response {
    let run_async = q.background.unwrap_or(false) || body.background.unwrap_or(false);
    if run_async {
        let dir = state.data_dir.clone();
        let rid_c = run_id.clone();
        let existing = match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid_c)).await {
            Ok(Ok(Some(r))) => r,
            Ok(Ok(None)) => {
                return structured_error(StatusCode::NOT_FOUND, "not_found", format!("Run not found: {}", run_id));
            }
            Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
            Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
        };
        let eng = Arc::clone(&state.engine);
        let patch = body.param_patch.clone();
        let note = body.note.clone();
        tokio::spawn(async move {
            let _ = eng
                .rerun_from_step(&run_id, &step_id, patch, &note, "human_web")
                .await;
        });
        let mut val = serde_json::to_value(existing).unwrap_or_else(|_| json!({}));
        if let Some(m) = val.as_object_mut() {
            m.insert("accepted_async".to_string(), json!(true));
        }
        return Json(val).into_response();
    }
    match state
        .engine
        .rerun_from_step(&run_id, &step_id, body.param_patch, &body.note, "human_web")
        .await
    {
        Ok(run) => Json(serde_json::to_value(run).unwrap_or_else(|_| json!({}))).into_response(),
        Err(e) => engine_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct UploadArtifactQuery {
    filename: Option<String>,
    step_id: Option<String>,
}

fn parse_single_byte_range(range_hdr: &str, total: usize) -> Option<(usize, usize)> {
    if total == 0 {
        return None;
    }
    let spec = range_hdr.trim().strip_prefix("bytes=")?.trim();
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();
    if start_s.is_empty() {
        let suffix: usize = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: usize = start_s.parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        let parsed: usize = end_s.parse().ok()?;
        parsed.min(total - 1)
    };
    if start > end {
        return None;
    }
    Some((start, end))
}

async fn api_upload_run_artifact(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Query(q): Query<UploadArtifactQuery>,
    bytes: Bytes,
) -> Response {
    if bytes.is_empty() {
        return structured_error(StatusCode::BAD_REQUEST, "empty_upload", "Uploaded file body is empty");
    }
    let eng = Arc::clone(&state.engine);
    let fname = q
        .filename
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("upload.bin")
        .to_string();
    let step_id = q.step_id.clone();
    let size_bytes = bytes.len();
    let data = bytes.to_vec();
    match tokio::task::spawn_blocking(move || {
        eng.save_run_upload(&run_id, step_id.as_deref(), &fname, &data)
    })
    .await
    {
        Ok(Ok(art)) => {
            let full_path = format!("runs/{}", art.path);
            Json(json!({
                "artifact": art,
                "artifact_id": art.artifact_id,
                "name": art.name,
                "kind": art.kind,
                "path": full_path,
                "relative_path": art.path,
                "size_bytes": size_bytes,
            }))
            .into_response()
        }
        Ok(Err(e)) => engine_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_download_artifact(
    State(state): State<AppState>,
    AxumPath((run_id, artifact_id)): AxumPath<(String, String)>,
    req_headers: HeaderMap,
) -> Response {
    let (file_path, _art) = match state.engine.resolve_artifact_file(&run_id, &artifact_id) {
        Ok(pair) => pair,
        Err(e) => return engine_err_resp(e),
    };
    let bytes = match std::fs::read(&file_path) {
        Ok(b) => b,
        Err(e) => {
            return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "io_error", e.to_string());
        }
    };
    let ext = file_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let media = match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "svg" => "image/svg+xml",
        "json" => "application/json",
        "md" => "text/markdown; charset=utf-8",
        "log" | "txt" => "text/plain; charset=utf-8",
        "vsdx" => "application/vnd.ms-visio.drawing",
        "xml" | "svd" => "application/xml; charset=utf-8",
        _ => "application/octet-stream",
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(media));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if ext == "vsdx" {
        if let Some(fname) = file_path.file_name().and_then(|s| s.to_str()) {
            if let Ok(hv) = HeaderValue::from_str(&format!("attachment; filename=\"{}\"", fname)) {
                headers.insert(header::CONTENT_DISPOSITION, hv);
            }
        }
    }
    if let Some(range_val) = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        let total = bytes.len();
        if let Some((start, end)) = parse_single_byte_range(range_val, total) {
            let slice = bytes[start..=end].to_vec();
            if let Ok(hv) = HeaderValue::from_str(&format!("bytes {}-{}/{}", start, end, total)) {
                headers.insert(header::CONTENT_RANGE, hv);
            }
            if let Ok(hv) = HeaderValue::from_str(&slice.len().to_string()) {
                headers.insert(header::CONTENT_LENGTH, hv);
            }
            return (StatusCode::PARTIAL_CONTENT, headers, slice).into_response();
        }
        if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{}", total)) {
            headers.insert(header::CONTENT_RANGE, hv);
        }
        return (StatusCode::RANGE_NOT_SATISFIABLE, headers, Vec::<u8>::new()).into_response();
    }
    if let Ok(hv) = HeaderValue::from_str(&bytes.len().to_string()) {
        headers.insert(header::CONTENT_LENGTH, hv);
    }
    (StatusCode::OK, headers, bytes).into_response()
}

async fn api_list_locks(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || workflows::list_locks(&dir)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize)]
struct AcquireLockRequest {
    resource: String,
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    ttl_seconds: Option<i64>,
    #[serde(default)]
    force: bool,
}

async fn api_acquire_lock(
    State(state): State<AppState>,
    Json(body): Json<AcquireLockRequest>,
) -> Response {
    let resource = body.resource.trim().to_string();
    if resource.is_empty() || resource.len() > 160 || resource.chars().any(|c| c.is_control()) {
        return structured_error(
            StatusCode::BAD_REQUEST,
            "invalid_resource",
            "资源标识不能为空，长度需 <= 160 且不可包含控制字符",
        );
    }
    let owner = body
        .owner
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("manual")
        .to_string();
    let reason = body
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("手动预占 / 维护窗口")
        .to_string();
    let ttl = body.ttl_seconds.unwrap_or(1800).clamp(30, 86400 * 7);
    let force = body.force;
    let dir = state.data_dir.clone();

    match tokio::task::spawn_blocking(move || {
        if force {
            let _ = store::release_lock(&dir, &resource, None);
        }
        store::acquire_lock(&dir, &resource, &owner, &reason, ttl)
    })
    .await
    {
        Ok(Ok((true, lock))) => Json(json!({
            "acquired": true,
            "lock": {
                "resource": lock.resource,
                "owner_run_id": lock.owner_run_id,
                "run_id": lock.owner_run_id,
                "step_id": lock.step_id,
                "acquired_at": lock.acquired_at,
                "expires_at": lock.expires_at,
            }
        }))
        .into_response(),
        Ok(Ok((false, holder))) => (
            StatusCode::CONFLICT,
            Json(json!({
                "acquired": false,
                "error": format!("资源 {} 已被 {} 占用", holder.resource, holder.owner_run_id),
                "holder": {
                    "resource": holder.resource,
                    "owner_run_id": holder.owner_run_id,
                    "run_id": holder.owner_run_id,
                    "step_id": holder.step_id,
                    "acquired_at": holder.acquired_at,
                    "expires_at": holder.expires_at,
                }
            })),
        )
            .into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize)]
struct RenewLockRequest {
    resource: String,
    #[serde(default)]
    ttl_seconds: Option<i64>,
}

async fn api_renew_lock(
    State(state): State<AppState>,
    Json(body): Json<RenewLockRequest>,
) -> Response {
    let resource = body.resource.trim().to_string();
    if resource.is_empty() {
        return structured_error(StatusCode::BAD_REQUEST, "invalid_resource", "资源标识不能为空");
    }
    let ttl = body.ttl_seconds.unwrap_or(1800).clamp(30, 86400 * 7);
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || store::renew_lock(&dir, &resource, ttl)).await {
        Ok(Ok(Some(lock))) => Json(json!({
            "renewed": true,
            "lock": {
                "resource": lock.resource,
                "owner_run_id": lock.owner_run_id,
                "run_id": lock.owner_run_id,
                "step_id": lock.step_id,
                "acquired_at": lock.acquired_at,
                "expires_at": lock.expires_at,
            }
        }))
        .into_response(),
        Ok(Ok(None)) => structured_error(StatusCode::NOT_FOUND, "lock_not_found", "未找到该资源锁或已释放"),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_prune_locks(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || store::prune_expired_locks(&dir)).await {
        Ok(Ok(pruned)) => Json(json!({ "pruned": pruned })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_release_lock(
    State(state): State<AppState>,
    AxumPath(resource): AxumPath<String>,
) -> Response {
    let res_name = resource.trim_start_matches('/').to_string();
    let dir = state.data_dir.clone();
    let rn = res_name.clone();
    match tokio::task::spawn_blocking(move || store::release_lock(&dir, &rn, None)).await {
        Ok(Ok(released)) => Json(json!({ "resource": res_name, "released": released })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct ProposalsQuery {
    status: Option<String>,
}

async fn api_list_proposals(
    State(state): State<AppState>,
    Query(q): Query<ProposalsQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let st = q.status;
    match tokio::task::spawn_blocking(move || {
        store::list_proposals_typed(&dir, st.as_deref())
    })
    .await
    {
        Ok(Ok(list)) => Json(list).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct HarnessTreeQuery {
    workflow_id: Option<String>,
}

async fn api_get_harness_tree(
    State(state): State<AppState>,
    Query(q): Query<HarnessTreeQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let wf_id = q.workflow_id;
    match tokio::task::spawn_blocking(move || {
        orlo_core::harness_evo::HarnessTree::capture(&dir, wf_id.as_deref())
    })
    .await
    {
        Ok(tree) => Json(tree).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct EvolveRunBody {
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    k: Option<usize>,
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    dry_run: Option<bool>,
    #[serde(default)]
    max_token_cost: Option<u64>,
    #[serde(default)]
    probe_timeout_sec: Option<u64>,
    #[serde(default)]
    verifier_cmd: Option<String>,
}

async fn api_evolve_run(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    body_opt: Option<Json<EvolveRunBody>>,
) -> Response {
    let body = body_opt.map(|Json(b)| b).unwrap_or_default();
    let evo_cfg = settings::load_harness_evolution_config(&state.data_dir);
    let resolved_pid = body
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            evo_cfg
                .get("provider_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .or_else(|| state.supervisor.resolve_default_provider_id(None).ok());
    let resolved_verifier = body
        .verifier_cmd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            evo_cfg
                .get("verifier_cmd")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        });
    let opts = orlo_core::harness_evo::EvolveOptions {
        mode: body
            .mode
            .as_deref()
            .map(orlo_core::harness_evo::EvolveMode::from_str_lossy)
            .unwrap_or(orlo_core::harness_evo::EvolveMode::Parallel),
        k: body.k.unwrap_or(1),
        provider_id: resolved_pid,
        dry_run: body.dry_run.unwrap_or(false),
        max_token_cost: body
            .max_token_cost
            .unwrap_or(orlo_core::harness_evo::DEFAULT_MAX_TOKEN_COST),
        probe_timeout_sec: body
            .probe_timeout_sec
            .unwrap_or(orlo_core::harness_evo::DEFAULT_PROBE_TIMEOUT_SEC),
        verifier_cmd: resolved_verifier,
        ..Default::default()
    };
    match orlo_core::harness_evo::evolve_run(&state.engine, &run_id, opts).await {
        Ok(res) => {
            if let Some(ref prop) = res.proposal {
                let _ = state.events_tx.send(json!({
                    "type": "proposal_updated",
                    "proposal_id": prop.proposal_id,
                    "status": prop.status,
                }));
            }
            Json(res).into_response()
        }
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "evolve_failed", e),
    }
}

async fn api_get_run_harness_ledger(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        orlo_core::harness_evo::load_run_harness_ledger(&dir, &run_id)
    })
    .await
    {
        Ok(Ok(Some(ledger))) => Json(ledger).into_response(),
        Ok(Ok(None)) => Json(json!({ "exists": false, "ledger": Value::Null })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize)]
struct ProposalReviewBody {
    accept: bool,
    #[serde(default)]
    note: String,
}

async fn api_review_proposal(
    State(state): State<AppState>,
    AxumPath(proposal_id): AxumPath<String>,
    Json(body): Json<ProposalReviewBody>,
) -> Response {
    match state
        .engine
        .evolution
        .review_proposal(&proposal_id, body.accept, &body.note, "human")
    {
        Ok(p) => {
            let _ = state.events_tx.send(json!({
                "type": "proposal_updated",
                "proposal_id": p.proposal_id,
                "status": p.status,
            }));
            Json(p).into_response()
        }
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) if e.starts_with("PERMISSION_DENIED") => structured_error(StatusCode::FORBIDDEN, "permission_denied", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

async fn api_list_programs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || orlo_core::program::list_programs(&dir, 100)).await {
        Ok(Ok(items)) => Json(json!({ "programs": items, "_engine": "rust-native" })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_create_program(
    State(state): State<AppState>,
    Json(body): Json<orlo_core::program::ProgramCreateInput>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || orlo_core::program::create_program(&dir, body)).await {
        Ok(Ok(detail)) => {
            let _ = state.events_tx.send(json!({
                "type": "program_updated",
                "program_id": detail.program.program_id,
                "status": detail.program.status,
            }));
            Json(detail).into_response()
        }
        Ok(Err(e)) if e.starts_with("UNTRUSTED_") => {
            structured_error(StatusCode::FORBIDDEN, "untrusted_workspace", e)
        }
        Ok(Err(e)) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_get_program(
    State(state): State<AppState>,
    AxumPath(program_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let pid = program_id.clone();
    match tokio::task::spawn_blocking(move || orlo_core::program::get_program_detail(&dir, &pid)).await {
        Ok(Ok(Some(detail))) => Json(detail).into_response(),
        Ok(Ok(None)) => structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Program not found: {}", program_id),
        ),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_delete_program(
    State(state): State<AppState>,
    AxumPath(program_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let pid = program_id.clone();
    match tokio::task::spawn_blocking(move || orlo_core::program::delete_program(&dir, &pid)).await {
        Ok(Ok(deleted)) => {
            let _ = state.events_tx.send(json!({
                "type": "program_updated",
                "program_id": program_id,
                "deleted": deleted,
            }));
            Json(json!({ "ok": true, "deleted": deleted })).into_response()
        }
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_dispatch_program(
    State(state): State<AppState>,
    AxumPath(program_id): AxumPath<String>,
    body_opt: Option<Json<orlo_core::program::DispatchProgramOpts>>,
) -> Response {
    let opts = body_opt.map(|Json(b)| b).unwrap_or_default();
    match orlo_core::program::dispatch_program(&state.engine, &state.orchestrator, &program_id, opts).await {
        Ok(detail) => {
            let _ = state.events_tx.send(json!({
                "type": "program_updated",
                "program_id": detail.program.program_id,
                "status": detail.program.status,
            }));
            Json(detail).into_response()
        }
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) if e.starts_with("WAITING_HUMAN") => structured_error(StatusCode::CONFLICT, "waiting_human", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "dispatch_failed", e),
    }
}

async fn api_convene_program_board(
    State(state): State<AppState>,
    AxumPath(program_id): AxumPath<String>,
    Json(body): Json<orlo_core::program::ConveneBoardInput>,
) -> Response {
    match orlo_core::program::convene_board_review(&state.data_dir, &state.orchestrator, &program_id, body).await {
        Ok(rec) => {
            let _ = state.events_tx.send(json!({
                "type": "program_updated",
                "program_id": program_id,
                "review_id": rec.review_id,
                "status": rec.status,
            }));
            Json(rec).into_response()
        }
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "board_failed", e),
    }
}

#[derive(Deserialize, Default)]
struct DecideProgramBoardBody {
    #[serde(default)]
    selected_option_id: Option<String>,
    approve: bool,
    #[serde(default)]
    note: String,
}

async fn api_decide_program_board(
    State(state): State<AppState>,
    AxumPath((program_id, review_id)): AxumPath<(String, String)>,
    Json(body): Json<DecideProgramBoardBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let pid = program_id.clone();
    let rid = review_id.clone();
    match tokio::task::spawn_blocking(move || {
        orlo_core::program::decide_board_review(
            &dir,
            &pid,
            &rid,
            body.selected_option_id.as_deref(),
            body.approve,
            &body.note,
            "human",
        )
    })
    .await
    {
        Ok(Ok(rec)) => {
            let _ = state.events_tx.send(json!({
                "type": "program_updated",
                "program_id": program_id,
                "review_id": rec.review_id,
                "status": rec.status,
            }));
            Json(rec).into_response()
        }
        Ok(Err(e)) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Ok(Err(e)) if e.starts_with("PERMISSION_DENIED") => {
            structured_error(StatusCode::FORBIDDEN, "permission_denied", e)
        }
        Ok(Err(e)) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_evolve_program(
    State(state): State<AppState>,
    AxumPath(program_id): AxumPath<String>,
    body_opt: Option<Json<EvolveRunBody>>,
) -> Response {
    let body = body_opt.map(|Json(b)| b).unwrap_or_default();
    let opts = orlo_core::harness_evo::EvolveOptions {
        mode: body
            .mode
            .as_deref()
            .map(orlo_core::harness_evo::EvolveMode::from_str_lossy)
            .unwrap_or(orlo_core::harness_evo::EvolveMode::Parallel),
        k: body.k.unwrap_or(1),
        provider_id: body.provider_id,
        dry_run: body.dry_run.unwrap_or(false),
        max_token_cost: body
            .max_token_cost
            .unwrap_or(orlo_core::harness_evo::DEFAULT_MAX_TOKEN_COST),
        probe_timeout_sec: body
            .probe_timeout_sec
            .unwrap_or(orlo_core::harness_evo::DEFAULT_PROBE_TIMEOUT_SEC),
        ..Default::default()
    };
    match orlo_core::program::evolve_program(&state.engine, &program_id, opts).await {
        Ok(val) => {
            if let Some(pid) = val
                .get("proposal")
                .and_then(|p| p.get("proposal_id"))
                .and_then(|s| s.as_str())
            {
                let _ = state.events_tx.send(json!({
                    "type": "proposal_updated",
                    "proposal_id": pid,
                    "status": "PENDING",
                }));
            }
            Json(val).into_response()
        }
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "evolve_failed", e),
    }
}

async fn build_inbox_items(state: &AppState) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    let dir = state.data_dir.clone();
    let (waiting_runs, proposals, failed_bots, pending_boards) = tokio::task::spawn_blocking(move || {
        let wr = store::list_runs(&dir, 50, Some("WAITING_HUMAN")).unwrap_or_default();
        let pr = store::list_proposals_typed(&dir, Some("PENDING")).unwrap_or_default();
        let fb = store::list_bot_runs(&dir, None, Some("FAILED"), 15).unwrap_or_default();
        let pb = orlo_core::program::list_pending_board_reviews(&dir);
        (wr, pr, fb, pb)
    })
    .await
    .unwrap_or_default();

    for brd in pending_boards {
        let opts_json: Vec<Value> = brd
            .options
            .iter()
            .map(|o| {
                json!({
                    "optionId": o.option_id,
                    "name": o.title,
                    "kind": o.risk_level,
                })
            })
            .collect();
        items.push(json!({
            "id": format!("board:{}", brd.review_id),
            "kind": "pending_board_decision",
            "severity": "high",
            "title": format!("联席评审呈批 · {}", brd.topic),
            "summary": brd.decision_summary,
            "program_id": brd.program_id,
            "review_id": brd.review_id,
            "options": opts_json,
            "created_at": brd.created_at,
        }));
    }

    for r in waiting_runs {
        items.push(json!({
            "id": format!("gate:{}", r.run_id),
            "kind": "waiting_human",
            "severity": "high",
            "title": format!("L2 门禁待审批 · {}", r.workflow_id),
            "summary": if r.summary.is_empty() { format!("步骤 {} 等待人工确认", r.current_step_id.as_deref().unwrap_or("-")) } else { r.summary },
            "run_id": r.run_id,
            "workflow_id": r.workflow_id,
            "step_id": r.current_step_id,
            "created_at": r.created_at,
        }));
    }
    for perm in state.supervisor.list_all_pending_permissions().await {
        let sid = perm.get("session_id").and_then(|v| v.as_str()).unwrap_or("");
        let rid = perm.get("request_id").and_then(|v| v.as_str()).unwrap_or("");
        let ttitle = perm.get("tool_title").and_then(|v| v.as_str()).unwrap_or(rid);
        let stitle = perm.get("session_title").and_then(|v| v.as_str()).unwrap_or(sid);
        items.push(json!({
            "id": format!("perm:{}:{}", sid, rid),
            "kind": "pending_permission",
            "severity": "high",
            "title": format!("Agent 权限请求 · {}", ttitle),
            "summary": format!("会话 {} 请求操作授权", stitle),
            "session_id": sid,
            "request_id": rid,
            "run_id": perm.get("run_id").cloned().unwrap_or(Value::Null),
            "options": perm.get("options").cloned().unwrap_or_else(|| json!([])),
            "created_at": perm.get("created_at").and_then(|v| v.as_str()).unwrap_or(""),
        }));
    }
    for prop in proposals {
        items.push(json!({
            "id": format!("prop:{}", prop.proposal_id),
            "kind": "pending_proposal",
            "severity": "medium",
            "title": format!("进化提案 · {}", prop.title),
            "summary": format!("{} -> {}", prop.kind, prop.target_file),
            "proposal_id": prop.proposal_id,
            "run_id": prop.run_id,
            "created_at": prop.created_at,
        }));
    }
    for brun in failed_bots {
        items.push(json!({
            "id": format!("bot:{}", brun.bot_run_id),
            "kind": "bot_failed",
            "severity": "medium",
            "title": format!("Bot 运行失败 · {}", brun.bot_id),
            "summary": brun.error.unwrap_or(brun.summary),
            "bot_id": brun.bot_id,
            "bot_run_id": brun.bot_run_id,
            "target_ref_id": brun.target_ref_id,
            "created_at": brun.created_at,
        }));
    }
    items.sort_by(|a, b| {
        let ta = a.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        let tb = b.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        tb.cmp(ta)
    });
    items
}

async fn api_get_inbox(State(state): State<AppState>) -> Response {
    let items = build_inbox_items(&state).await;
    let total = items.len();
    Json(json!({ "items": items, "total": total })).into_response()
}

// ---- Batch 8: Run-Scoped Supervisor & Run Tracker ----

async fn api_list_run_supervisor_sessions(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let rid = run_id.clone();
    match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid)).await {
        Ok(Ok(Some(_))) => {}
        Ok(Ok(None)) => {
            return structured_error(StatusCode::NOT_FOUND, "not_found", format!("Run not found: {}", run_id));
        }
        Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
    match state.supervisor.list_sessions_for_run(&run_id).await {
        Ok(sessions) => Json(json!({ "sessions": sessions })).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct CreateRunSupervisorBody {
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    step_id: Option<String>,
    #[serde(default)]
    permission_policy: Option<String>,
    #[serde(default)]
    supervision_mode: Option<String>,
    #[serde(default)]
    initial_prompt: Option<String>,
}

async fn api_create_run_supervisor_session(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Json(body): Json<CreateRunSupervisorBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let rid = run_id.clone();
    let run = match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid)).await {
        Ok(Ok(Some(r))) => r,
        Ok(Ok(None)) => {
            return structured_error(StatusCode::NOT_FOUND, "not_found", format!("Run not found: {}", run_id));
        }
        Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    };
    let ai_view = state.engine.build_ai_view(&run);
    match state
        .supervisor
        .create_run_session(
            &run_id,
            body.provider_id.as_deref(),
            body.step_id.as_deref(),
            body.supervision_mode.as_deref().unwrap_or("triage"),
            body.permission_policy.as_deref().unwrap_or("ask_all"),
            body.initial_prompt.as_deref(),
            Some(&ai_view),
            None,
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct ApplyPatchBody {
    #[serde(default)]
    param_patch: serde_json::Map<String, Value>,
    #[serde(default)]
    diagnosis: String,
}

async fn api_apply_supervisor_patch(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<ApplyPatchBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let sid = session_id.clone();
    let sess = match tokio::task::spawn_blocking(move || store::get_supervisor_session(&dir, &sid)).await {
        Ok(Ok(Some(s))) => s,
        Ok(Ok(None)) => {
            return structured_error(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Supervisor session not found: {}", session_id),
            );
        }
        Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    };
    let Some(run_id) = sess.run_id.clone().filter(|s| !s.is_empty()) else {
        return structured_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "Session is not bound to a workflow run",
        );
    };
    let patch_val = Value::Object(body.param_patch.clone());
    let run = match state
        .engine
        .resume_retry(&run_id, Some(body.param_patch), &body.diagnosis, "supervisor")
        .await
    {
        Ok(r) => r,
        Err(e) => return engine_err_resp(e),
    };
    let ev = state
        .supervisor
        .record_param_patch_applied(&session_id, &patch_val, &body.diagnosis, &run.status)
        .await
        .unwrap_or_else(|_| json!({}));
    Json(json!({ "ok": true, "run": run, "event": ev })).into_response()
}

#[derive(Deserialize, Default)]
struct RunTrackerSessionBody {
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    permission_policy: Option<String>,
    #[serde(default)]
    auto_track: Option<bool>,
}

async fn api_run_tracker_session(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Json(body): Json<RunTrackerSessionBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let rid = run_id.clone();
    let run = match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid)).await {
        Ok(Ok(Some(r))) => r,
        Ok(Ok(None)) => {
            return structured_error(StatusCode::NOT_FOUND, "not_found", format!("Run not found: {}", run_id));
        }
        Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    };
    if let Some(enabled) = body.auto_track {
        state.supervisor.set_run_auto_track(&run_id, enabled);
    }
    let ai_view = state.engine.build_ai_view(&run);
    match state
        .supervisor
        .ensure_run_tracker_session(
            &run_id,
            &run.workflow_id,
            body.provider_id.as_deref(),
            body.permission_policy.as_deref().unwrap_or("auto_wf_read"),
            Some(&ai_view),
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct RunAutoTrackBody {
    enabled: bool,
    #[serde(default)]
    provider_id: Option<String>,
}

async fn api_run_tracker_auto_track(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Json(body): Json<RunAutoTrackBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let rid = run_id.clone();
    let run = match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid)).await {
        Ok(Ok(Some(r))) => r,
        Ok(Ok(None)) => {
            return structured_error(StatusCode::NOT_FOUND, "not_found", format!("Run not found: {}", run_id));
        }
        Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    };
    let mut res = state.supervisor.set_run_auto_track(&run_id, body.enabled);
    if body.enabled {
        let ai_view = state.engine.build_ai_view(&run);
        if let Ok(ens) = state
            .supervisor
            .ensure_run_tracker_session(&run_id, &run.workflow_id, body.provider_id.as_deref(), "auto_wf_read", Some(&ai_view))
            .await
        {
            if let Some(m) = res.as_object_mut() {
                m.insert("session".to_string(), ens["session"].clone());
            }
        }
    }
    Json(res).into_response()
}

#[derive(Deserialize, Default)]
struct RunTrackerReviewBody {
    #[serde(default)]
    provider_id: Option<String>,
}

async fn api_run_tracker_review(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Json(body): Json<RunTrackerReviewBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let rid = run_id.clone();
    let run = match tokio::task::spawn_blocking(move || store::get_run(&dir, &rid)).await {
        Ok(Ok(Some(r))) => r,
        Ok(Ok(None)) => {
            return structured_error(StatusCode::NOT_FOUND, "not_found", format!("Run not found: {}", run_id));
        }
        Ok(Err(e)) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    };
    let ai_view = state.engine.build_ai_view(&run);
    match state
        .supervisor
        .run_post_mortem(&run_id, &run.workflow_id, ai_view, body.provider_id.as_deref())
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

fn ir_err_resp(err: IrError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_REQUEST);
    structured_error(status, err.code, err.message)
}

fn orch_err_resp(err: OrchestratorError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_REQUEST);
    structured_error(status, err.code, err.message)
}

fn copilot_err_resp(err: CopilotError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_GATEWAY);
    structured_error(status, err.code, err.message)
}

// =========================================================================
// Batch 7: Workflows, Graphs, Skills, Copilot, Orchestrator & FTS5 Memory
// =========================================================================

async fn api_list_workflows(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::list_workflows_metadata(&dir)).await {
        Ok(list) => Json(Value::Array(list)).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_reload_workflows(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        let (graphs, load_errors) = ir::discover_graphs_and_workflows(&dir);
        let meta: Vec<Value> = graphs.into_iter().map(|g| g.to_workflow_metadata()).collect();
        (meta, load_errors)
    })
    .await
    {
        Ok((meta, load_errors)) => {
            let count = meta.len();
            let _ = state
                .events_tx
                .send(json!({ "type": "workflows_updated", "count": count }));
            Json(json!({
                "ok": true,
                "count": count,
                "workflows": meta,
                "load_errors": load_errors,
            }))
            .into_response()
        }
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_create_workflow(
    State(state): State<AppState>,
    Json(body): Json<CreateWorkflowInput>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::scaffold_workflow(&dir, body)).await {
        Ok(Ok(val)) => {
            let wid = val
                .get("workflow_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let _ = state
                .events_tx
                .send(json!({ "type": "workflows_updated", "created": wid }));
            Json(val).into_response()
        }
        Ok(Err(e)) => ir_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_list_graphs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::list_graphs_json(&dir)).await {
        Ok(val) => Json(Value::Array(val)).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_get_graph(
    State(state): State<AppState>,
    AxumPath(workflow_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::get_graph_with_validation(&dir, &workflow_id))
        .await
    {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => ir_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_validate_graph(State(state): State<AppState>, Json(payload): Json<Value>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::validate_graph_payload(&dir, &payload)).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_create_graph(State(state): State<AppState>, Json(payload): Json<Value>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::save_graph(&dir, &payload, None)).await {
        Ok(Ok(val)) => {
            let wid = val
                .get("graph")
                .and_then(|g| g.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let _ = state
                .events_tx
                .send(json!({ "type": "workflows_updated", "saved": wid }));
            Json(val).into_response()
        }
        Ok(Err(e)) => ir_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_save_graph(
    State(state): State<AppState>,
    AxumPath(workflow_id): AxumPath<String>,
    Json(payload): Json<Value>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::save_graph(&dir, &payload, Some(&workflow_id)))
        .await
    {
        Ok(Ok(val)) => {
            let _ = state
                .events_tx
                .send(json!({ "type": "workflows_updated", "saved": val["graph"]["id"] }));
            Json(val).into_response()
        }
        Ok(Err(e)) => ir_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_delete_graph(
    State(state): State<AppState>,
    AxumPath(workflow_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let wid_ev = workflow_id.clone();
    match tokio::task::spawn_blocking(move || ir::delete_graph(&dir, &workflow_id)).await {
        Ok(Ok(true)) => {
            let _ = state
                .events_tx
                .send(json!({ "type": "workflows_updated", "deleted": wid_ev }));
            Json(json!({ "ok": true, "workflow_id": wid_ev })).into_response()
        }
        Ok(Ok(false)) => structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Declarative graph not found: {}", wid_ev),
        ),
        Ok(Err(e)) => ir_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_list_skills(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || skills::discover_skills(&dir)).await {
        Ok(items) => Json(json!({ "skills": items })).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_get_skill_detail(
    State(state): State<AppState>,
    AxumPath(skill_name): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let name_err = skill_name.clone();
    match tokio::task::spawn_blocking(move || skills::read_skill_content(&dir, &skill_name, 12000))
        .await
    {
        Ok(Some(sk)) => Json(sk).into_response(),
        Ok(None) => structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Skill not found: {}", name_err),
        ),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize)]
struct ImportSkillBody {
    skill_name: String,
    #[serde(default)]
    workflow_id: Option<String>,
    #[serde(default = "default_import_provider")]
    provider_id: String,
    #[serde(default)]
    use_ai: bool,
}

fn default_import_provider() -> String {
    "agy-acp".to_string()
}

async fn api_import_skill(
    State(state): State<AppState>,
    Json(body): Json<ImportSkillBody>,
) -> Response {
    match skills::import_skill_to_graph(
        &state.data_dir,
        &state.copilot,
        &body.skill_name,
        body.workflow_id.as_deref(),
        &body.provider_id,
        body.use_ai,
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => ir_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
struct CreateCopilotSessionBody {
    provider_id: Option<String>,
}

async fn api_create_copilot_session(
    State(state): State<AppState>,
    body: Option<Json<CreateCopilotSessionBody>>,
) -> Response {
    let pid = body.and_then(|b| b.0.provider_id);
    match state.copilot.create_session(pid.as_deref()).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => copilot_err_resp(e),
    }
}

async fn api_get_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    match state.copilot.get_session_state(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => copilot_err_resp(e),
    }
}

#[derive(Deserialize)]
struct CopilotChatBody {
    message: String,
    #[serde(default)]
    graph: Option<Value>,
    #[serde(default)]
    validation_issues: Option<Vec<Value>>,
    #[serde(default)]
    wait: bool,
}

async fn api_chat_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<CopilotChatBody>,
) -> Response {
    match state
        .copilot
        .chat(
            &session_id,
            &body.message,
            body.graph,
            body.validation_issues,
            body.wait,
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => copilot_err_resp(e),
    }
}

async fn api_cancel_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    match state.copilot.cancel_turn(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => copilot_err_resp(e),
    }
}

#[derive(Deserialize)]
struct CopilotConfigBody {
    config_id: String,
    value: String,
}

async fn api_config_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<CopilotConfigBody>,
) -> Response {
    match state
        .copilot
        .set_config_option(&session_id, &body.config_id, &body.value)
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => copilot_err_resp(e),
    }
}

async fn api_close_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    let val = state.copilot.close_session(&session_id).await;
    Json(val).into_response()
}

async fn api_stream_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    let (snap, rx) = match state.copilot.subscribe(&session_id).await {
        Ok(pair) => pair,
        Err(e) => return copilot_err_resp(e),
    };
    let mut init_obj = snap.as_object().cloned().unwrap_or_default();
    init_obj.insert("type".to_string(), json!("snapshot"));
    let init_event = Ok::<Event, Infallible>(
        Event::default().data(Value::Object(init_obj).to_string()),
    );

    let live_stream = stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    let data = ev.to_string();
                    return Some((Ok::<Event, Infallible>(Event::default().data(data)), rx));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });

    let combined = stream::once(async move { init_event }).chain(live_stream);
    Sse::new(combined)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(20)).text("keepalive"))
        .into_response()
}

async fn api_list_bots(State(state): State<AppState>) -> Response {
    Json(json!({ "bots": state.bots.list_bots(), "_engine": "rust-native" })).into_response()
}

async fn api_list_bot_templates() -> Response {
    Json(json!({ "templates": bots::get_bot_templates() })).into_response()
}

#[derive(Deserialize, Default)]
struct BotFeedQuery {
    bot_id: Option<String>,
    status: Option<String>,
    limit: Option<usize>,
}

async fn api_list_bot_feed(
    State(state): State<AppState>,
    Query(q): Query<BotFeedQuery>,
) -> Response {
    let feed = state
        .bots
        .list_feed(q.bot_id.as_deref(), q.status.as_deref(), q.limit.unwrap_or(60).clamp(1, 200));
    Json(json!({ "feed": feed })).into_response()
}

#[derive(Deserialize, Default)]
struct GenerateBotDraftBody {
    #[serde(default)]
    prompt: String,
}

async fn api_generate_bot_draft(Json(body): Json<GenerateBotDraftBody>) -> Response {
    Json(json!({ "draft": bots::generate_bot_draft_from_prompt(&body.prompt) })).into_response()
}

async fn api_create_bot(
    State(state): State<AppState>,
    Json(cfg): Json<BotConfig>,
) -> Response {
    match state.bots.save_bot_config(cfg) {
        Ok(bot) => Json(json!({ "bot": bot })).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

async fn api_update_bot(
    State(state): State<AppState>,
    AxumPath(bot_id): AxumPath<String>,
    Json(mut cfg): Json<BotConfig>,
) -> Response {
    cfg.id = bot_id;
    match state.bots.save_bot_config(cfg) {
        Ok(bot) => Json(json!({ "bot": bot })).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

async fn api_delete_bot(
    State(state): State<AppState>,
    AxumPath(bot_id): AxumPath<String>,
) -> Response {
    match state.bots.delete_bot_config(&bot_id) {
        Ok(res) => Json(res).into_response(),
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

#[derive(Deserialize, Default)]
struct BotRunsQuery {
    bot_id: Option<String>,
    limit: Option<usize>,
}

async fn api_list_bot_runs(
    State(state): State<AppState>,
    Query(q): Query<BotRunsQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let lim = q.limit.unwrap_or(50).clamp(1, 200);
    match tokio::task::spawn_blocking(move || {
        store::list_bot_runs(&dir, q.bot_id.as_deref(), None, lim)
    })
    .await
    {
        Ok(Ok(runs)) => Json(json!({ "runs": runs })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize)]
struct ToggleBotBody {
    enabled: bool,
}

async fn api_toggle_bot(
    State(state): State<AppState>,
    AxumPath(bot_id): AxumPath<String>,
    Json(body): Json<ToggleBotBody>,
) -> Response {
    match state.bots.set_enabled(&bot_id, body.enabled) {
        Ok(res) => Json(res).into_response(),
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

#[derive(Deserialize, Default)]
struct TriggerBotBody {
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    bypass_cooldown: Option<bool>,
}

async fn api_trigger_bot(
    State(state): State<AppState>,
    AxumPath(bot_id): AxumPath<String>,
    body: Option<Json<TriggerBotBody>>,
) -> Response {
    let (params, bypass) = body
        .map(|b| (b.0.params, b.0.bypass_cooldown.unwrap_or(true)))
        .unwrap_or((None, true));
    match state
        .bots
        .trigger_bot(&bot_id, "manual", "web_console", params, bypass, false, false, None)
        .await
    {
        Ok(rec) => Json(rec).into_response(),
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

#[derive(Deserialize, Default)]
struct DryRunBotBody {
    #[serde(default)]
    sample_file: Option<String>,
    #[serde(default)]
    sample_text: Option<String>,
    #[serde(default)]
    execute_target: Option<bool>,
}

async fn api_dry_run_bot(
    State(state): State<AppState>,
    AxumPath(bot_id): AxumPath<String>,
    body: Option<Json<DryRunBotBody>>,
) -> Response {
    let b = body.map(|x| x.0).unwrap_or_default();
    match state
        .bots
        .dry_run_bot(
            &bot_id,
            b.sample_file.as_deref(),
            b.sample_text.as_deref(),
            b.execute_target.unwrap_or(false),
        )
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) if e.starts_with("NOT_FOUND") => structured_error(StatusCode::NOT_FOUND, "not_found", e),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

async fn api_bot_webhook(
    State(state): State<AppState>,
    AxumPath(bot_id): AxumPath<String>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body_bytes: axum::body::Bytes,
) -> Response {
    let bot = match state.bots.get_bot(&bot_id) {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::NOT_FOUND, "not_found", e),
    };
    if bot.trigger.kind != "webhook" {
        return structured_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("Bot '{}' is not configured for webhook triggers", bot_id),
        );
    }
    let secret = headers
        .get("x-webhook-secret")
        .and_then(|v| v.to_str().ok())
        .map(String::from)
        .or_else(|| q.get("secret").cloned());
    if !state.bots.verify_webhook_secret(&bot, secret.as_deref()) {
        return structured_error(StatusCode::UNAUTHORIZED, "unauthorized", "Invalid webhook secret");
    }
    let extra = if body_bytes.is_empty() {
        None
    } else if let Ok(v) = serde_json::from_slice::<Value>(&body_bytes) {
        Some(if v.is_object() { v } else { json!({ "payload": v }) })
    } else {
        None
    };
    match state
        .bots
        .trigger_bot(&bot_id, "webhook", "http_webhook", extra, false, false, false, None)
        .await
    {
        Ok(rec) => Json(rec).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

// ---- Batch 8: Bot Swarm Live Control Plane ----

async fn api_get_swarm_run(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
) -> Response {
    Json(state.swarm.snapshot(&run_id)).into_response()
}

#[derive(Deserialize, Default)]
struct SwarmSpawnBody {
    name: String,
    #[serde(default)]
    blueprint_id: String,
    #[serde(default)]
    bot_type: String,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    task: String,
    #[serde(default)]
    parent_instance_id: Option<String>,
    #[serde(default)]
    group_id: Option<String>,
    #[serde(default)]
    dedup_key: String,
    #[serde(default)]
    canvas_pack_ids: Vec<String>,
    #[serde(default)]
    group_pack_ids: Vec<String>,
    #[serde(default)]
    bot_pack_ids: Vec<String>,
    #[serde(default)]
    add_pack_ids: Vec<String>,
    #[serde(default)]
    deny_tools: Vec<String>,
    #[serde(default)]
    inheritance_mode: String,
    #[serde(default)]
    budget_share_ratio: Option<f64>,
}

async fn api_spawn_swarm_bot(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Json(body): Json<SwarmSpawnBody>,
) -> Response {
    let parent_eff: Option<EffectiveToolSet> = body.parent_instance_id.as_deref().and_then(|pid| {
        let snap = state.swarm.snapshot(&run_id);
        snap.get("instances")
            .and_then(|m| m.get(pid))
            .and_then(|rec| rec.get("effective_tools"))
            .and_then(|v| serde_json::from_value(v.clone()).ok())
    });
    let eff = tool_packs::resolve_effective_tools(
        &state.data_dir,
        &ResolveToolPacksInput {
            canvas_pack_ids: body.canvas_pack_ids,
            group_pack_ids: body.group_pack_ids,
            bot_pack_ids: body.bot_pack_ids,
            add_pack_ids: body.add_pack_ids,
            deny_tools: body.deny_tools,
            inheritance_mode: if body.inheritance_mode.trim().is_empty() {
                "narrow_only".to_string()
            } else {
                body.inheritance_mode
            },
        },
        parent_eff.as_ref(),
    );
    let eff_val = serde_json::to_value(eff).ok();
    let mode_label = if body.mode.trim().is_empty() {
        "spawn".to_string()
    } else {
        body.mode.clone()
    };
    let (ok, reason, rec) = state.swarm.spawn_bot(
        &run_id,
        SpawnParams {
            name: body.name,
            blueprint_id: body.blueprint_id,
            bot_type: body.bot_type,
            mode: body.mode,
            task: body.task,
            parent_instance_id: body.parent_instance_id,
            group_id: body.group_id,
            dedup_key: body.dedup_key,
            effective_tools: eff_val,
            policy_override: None,
            budget_share_ratio: body.budget_share_ratio.unwrap_or(0.5),
        },
    );
    if !ok {
        return structured_error(StatusCode::CONFLICT, "conflict", reason);
    }
    let _ = state.events_tx.send(json!({
        "type": "swarm_updated",
        "run_id": run_id,
        "action": mode_label,
    }));
    Json(json!({ "ok": true, "instance": rec })).into_response()
}

#[derive(Deserialize, Default)]
struct SwarmControlBody {
    scope: String,
    target_id: String,
    action: String,
    #[serde(default)]
    directive_text: String,
    #[serde(default)]
    priority: String,
    #[serde(default)]
    policy_patch: Option<Value>,
}

async fn api_control_swarm(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
    Json(body): Json<SwarmControlBody>,
) -> Response {
    let res = state.swarm.apply_control(
        &run_id,
        &body.scope,
        &body.target_id,
        &body.action,
        &body.directive_text,
        &body.priority,
        body.policy_patch.as_ref(),
    );
    let _ = state.events_tx.send(json!({
        "type": "swarm_updated",
        "run_id": run_id,
        "action": body.action,
        "scope": body.scope,
    }));
    Json(res).into_response()
}

#[derive(Deserialize, Default)]
struct OrchCatalogQuery {
    session_id: Option<String>,
}

async fn api_orchestrator_catalog(
    State(state): State<AppState>,
    Query(q): Query<OrchCatalogQuery>,
) -> Response {
    let val = state.orchestrator.get_catalog(q.session_id.as_deref());
    Json(val).into_response()
}

async fn api_orchestrator_profiles(State(state): State<AppState>) -> Response {
    Json(json!({
        "default_profile": state.orchestrator.get_default_profile_id(),
        "profiles": state.orchestrator.list_profiles(),
    }))
    .into_response()
}

async fn api_orchestrator_upsert_profile(
    State(state): State<AppState>,
    AxumPath(profile_id): AxumPath<String>,
    Json(payload): Json<Value>,
) -> Response {
    match state.orchestrator.upsert_profile(&profile_id, &payload) {
        Ok(saved) => Json(json!({ "ok": true, "profile": saved })).into_response(),
        Err(e) => orch_err_resp(e),
    }
}

async fn api_orchestrator_delete_profile(
    State(state): State<AppState>,
    AxumPath(profile_id): AxumPath<String>,
) -> Response {
    match state.orchestrator.delete_profile(&profile_id) {
        Ok(true) => Json(json!({ "ok": true, "profile_id": profile_id })).into_response(),
        Ok(false) => structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Profile not found: {}", profile_id),
        ),
        Err(e) => orch_err_resp(e),
    }
}

#[derive(Deserialize)]
struct OrchProfileIdBody {
    profile_id: String,
}

async fn api_orchestrator_set_default(
    State(state): State<AppState>,
    Json(body): Json<OrchProfileIdBody>,
) -> Response {
    match state.orchestrator.set_default_profile(&body.profile_id) {
        Ok(cfg) => Json(json!({
            "ok": true,
            "default_profile": cfg.get("default_profile").cloned().unwrap_or(Value::Null),
        }))
        .into_response(),
        Err(e) => orch_err_resp(e),
    }
}

async fn api_orchestrator_set_session_profile(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<OrchProfileIdBody>,
) -> Response {
    match state
        .orchestrator
        .set_session_profile(&session_id, &body.profile_id)
    {
        Ok(prof) => {
            let preamble = state.orchestrator.build_orchestrator_preamble(
                Some(&body.profile_id),
                &session_id,
                0,
            );
            state
                .supervisor
                .queue_session_preamble(&session_id, preamble)
                .await;
            Json(json!({
                "ok": true,
                "session_id": session_id,
                "profile": prof,
            }))
            .into_response()
        }
        Err(e) => orch_err_resp(e),
    }
}

async fn api_orchestrator_delegate(
    State(state): State<AppState>,
    Json(req): Json<DelegateRequest>,
) -> Response {
    match state.orchestrator.delegate(req).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => orch_err_resp(e),
    }
}

#[derive(Deserialize)]
struct OrchFanoutBody {
    tasks: Vec<Value>,
    #[serde(default)]
    parent_session_id: Option<String>,
    #[serde(default = "default_fanout_conc")]
    max_concurrency: usize,
}

fn default_fanout_conc() -> usize {
    3
}

#[derive(Deserialize)]
struct OrchDispatchBody {
    parent_session_id: String,
    #[serde(default)]
    raw_user_text: String,
    tasks: Vec<Value>,
    #[serde(default)]
    max_concurrency: usize,
}

async fn api_orchestrator_dispatch(
    State(state): State<AppState>,
    Json(body): Json<OrchDispatchBody>,
) -> Response {
    match state
        .orchestrator
        .explicit_dispatch(
            &body.parent_session_id,
            &body.raw_user_text,
            body.tasks,
            body.max_concurrency,
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => orch_err_resp(e),
    }
}

async fn api_orchestrator_fanout(
    State(state): State<AppState>,
    Json(body): Json<OrchFanoutBody>,
) -> Response {
    let val = state
        .orchestrator
        .fanout(body.tasks, body.parent_session_id, body.max_concurrency)
        .await;
    Json(val).into_response()
}

#[derive(Deserialize, Default)]
struct MemoriesQuery {
    scope: Option<String>,
    project_id: Option<String>,
    kind: Option<String>,
    include_invalidated: Option<bool>,
    limit: Option<usize>,
}

async fn api_list_memories(
    State(state): State<AppState>,
    Query(q): Query<MemoriesQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        memory::list_memories(
            &dir,
            q.scope.as_deref(),
            q.project_id.as_deref(),
            q.kind.as_deref(),
            q.include_invalidated.unwrap_or(false),
            q.limit.unwrap_or(120),
        )
    })
    .await
    {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_memory_stats(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || memory::memory_stats(&dir)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_search_memories(
    State(state): State<AppState>,
    Json(mut body): Json<MemorySearchInput>,
) -> Response {
    body.touch = false;
    let query_echo = body.query.clone();
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || memory::search_memories(&dir, &body)).await {
        Ok(Ok(items)) => Json(json!({ "query": query_echo, "memories": items })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_create_memory(
    State(state): State<AppState>,
    Json(body): Json<MemoryCreateInput>,
) -> Response {
    if body.content.trim().is_empty() {
        return structured_error(StatusCode::BAD_REQUEST, "bad_request", "content cannot be empty");
    }
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || memory::add_memory(&dir, body)).await {
        Ok(Ok(mem)) => Json(json!({ "ok": true, "memory": mem })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_update_memory(
    State(state): State<AppState>,
    AxumPath(memory_id): AxumPath<String>,
    Json(body): Json<MemoryUpdateInput>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || memory::update_memory(&dir, &memory_id, body)).await {
        Ok(Ok(mem)) => Json(json!({ "ok": true, "memory": mem })).into_response(),
        Ok(Err(e)) if e.contains("not found") => {
            structured_error(StatusCode::NOT_FOUND, "not_found", e)
        }
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_invalidate_memory(
    State(state): State<AppState>,
    AxumPath(memory_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || memory::invalidate_memory(&dir, &memory_id)).await {
        Ok(Ok(mem)) => Json(json!({ "ok": true, "memory": mem })).into_response(),
        Ok(Err(e)) if e.contains("not found") => {
            structured_error(StatusCode::NOT_FOUND, "not_found", e)
        }
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_restore_memory(
    State(state): State<AppState>,
    AxumPath(memory_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || memory::restore_memory(&dir, &memory_id)).await {
        Ok(Ok(mem)) => Json(json!({ "ok": true, "memory": mem })).into_response(),
        Ok(Err(e)) if e.contains("not found") => {
            structured_error(StatusCode::NOT_FOUND, "not_found", e)
        }
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_delete_memory(
    State(state): State<AppState>,
    AxumPath(memory_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    let mid_echo = memory_id.clone();
    match tokio::task::spawn_blocking(move || memory::delete_memory_checked(&dir, &memory_id)).await
    {
        Ok(Ok(true)) => Json(json!({ "ok": true, "memory_id": mid_echo })).into_response(),
        Ok(Ok(false)) => structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Memory not found: {}", mid_echo),
        ),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_extract_memory(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || memory::extract_from_session(&dir, &session_id)).await
    {
        Ok(Ok(val)) => {
            let mut out = val;
            if let Some(obj) = out.as_object_mut() {
                obj.entry("ok".to_string()).or_insert_with(|| json!(true));
            }
            Json(out).into_response()
        }
        Ok(Err(e)) if e.contains("未找到") || e.contains("not found") => {
            structured_error(StatusCode::NOT_FOUND, "not_found", e)
        }
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_diagnostics_perf(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    let started_at = state.started_at_unix;
    let uptime_sec = state.started_instant.elapsed().as_secs_f64();
    let active_acp = state.acp_manager.active_count() + state.supervisor.active_session_count();
    let sse_subs = state.events_tx.receiver_count();
    match tokio::task::spawn_blocking(move || {
        let bots_count = workflows::count_bots(&dir);
        services::collect_perf_diagnostics_payload(
            &dir,
            started_at,
            uptime_sec,
            active_acp,
            sse_subs,
            bots_count,
        )
    })
    .await
    {
        Ok(payload) => Json(payload).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct CleanupQuery {
    days: Option<u64>,
}

async fn api_diagnostics_cleanup(
    State(state): State<AppState>,
    Query(q): Query<CleanupQuery>,
) -> Response {
    let dir_str = state.data_dir.to_string_lossy().to_string();
    let days = q.days.unwrap_or(14);
    match tokio::task::spawn_blocking(move || services::cleanup_old_storage(&dir_str, days)).await {
        Ok(report) => Json(report).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct FsBrowseQuery {
    path: Option<String>,
    mode: Option<String>,
    accept: Option<String>,
}

async fn api_fs_browse(
    State(state): State<AppState>,
    Query(q): Query<FsBrowseQuery>,
) -> Response {
    let fallback = state.data_dir.to_string_lossy().to_string();
    let mode = q.mode.unwrap_or_else(|| "any".to_string());
    let accept_vec: Option<Vec<String>> = q.accept.map(|raw| {
        raw.split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    });
    match tokio::task::spawn_blocking(move || {
        services::browse_fs_filtered(q.path, Some(&fallback), &mode, accept_vec.as_deref())
    })
    .await
    {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::NOT_FOUND, "fs_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
struct LogsQuery {
    level: Option<String>,
    source: Option<String>,
    search: Option<String>,
    limit: Option<usize>,
}

async fn api_get_logs(
    State(state): State<AppState>,
    Query(q): Query<LogsQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let limit = q.limit.unwrap_or(250);
    match tokio::task::spawn_blocking(move || {
        workflows::read_recent_logs_filtered(
            &dir,
            q.level.as_deref(),
            q.source.as_deref(),
            q.search.as_deref(),
            limit,
        )
    })
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_clear_logs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || workflows::clear_logs(&dir)).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

// =========================================================================
// R1 Auth, R4 Agent/Silent Memory Extraction, & R5 Open Theme API
// =========================================================================

fn auth_err_resp(err: AuthError) -> Response {
    match err {
        AuthError::NotFound(m) => structured_error(StatusCode::BAD_REQUEST, "unknown_auth_target", m),
        AuthError::BinaryMissing(m) => {
            structured_error(StatusCode::UNPROCESSABLE_ENTITY, "binary_missing", m)
        }
        AuthError::LaunchFailed(m) => {
            structured_error(StatusCode::INTERNAL_SERVER_ERROR, "launch_failed", m)
        }
    }
}

async fn api_auth_providers(
    State(state): State<AppState>,
    Query(_q): Query<HashMap<String, String>>,
) -> Response {
    let val = auth::list_auth_providers(&state.data_dir).await;
    Json(val).into_response()
}

async fn api_auth_check(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Response {
    let target_id = body
        .as_ref()
        .and_then(|Json(v)| v.get("target_id").and_then(|s| s.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(tid) = target_id {
        match auth::check_target_auth(&state.data_dir, tid).await {
            Ok(p) => Json(json!({ "ok": true, "provider": p })).into_response(),
            Err(e) => auth_err_resp(e),
        }
    } else {
        let val = auth::list_auth_providers(&state.data_dir).await;
        Json(val).into_response()
    }
}

async fn api_auth_login(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let target_id = body
        .get("target_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if target_id.is_empty() {
        return structured_error(StatusCode::BAD_REQUEST, "bad_request", "target_id is required");
    }
    let mode = body.get("mode").and_then(|v| v.as_str());
    match auth::launch_login(&state.data_dir, target_id, mode).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => auth_err_resp(e),
    }
}

async fn api_extract_memory_agent(
    State(state): State<AppState>,
    Json(req): Json<AgentExtractRequest>,
) -> Response {
    match memory::extract_with_agent(&state.data_dir, &state.supervisor, req).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "memory_extract_failed", e),
    }
}

async fn api_silent_extract_status(State(state): State<AppState>) -> Response {
    let config = settings::load_memory_extraction_config(&state.data_dir);
    let status = memory::load_silent_extract_status(&state.data_dir);
    Json(json!({
        "config": config,
        "status": status,
    }))
    .into_response()
}

async fn api_silent_extract_update_config(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    if !body.is_object() {
        return structured_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "Request body must be a JSON object",
        );
    }
    let saved = settings::save_app_settings(&state.data_dir, &json!({ "memory_extraction": body }));
    let status = memory::load_silent_extract_status(&state.data_dir);
    Json(json!({
        "ok": true,
        "config": saved["memory_extraction"],
        "status": status,
    }))
    .into_response()
}

async fn api_silent_extract_tick(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Response {
    let force = body
        .as_ref()
        .and_then(|Json(v)| v.get("force").and_then(|b| b.as_bool()))
        .unwrap_or(true);
    let session_id = body
        .as_ref()
        .and_then(|Json(v)| v.get("session_id").and_then(|s| s.as_str()))
        .map(String::from);

    let res = memory::run_silent_extraction_tick(
        &state.data_dir,
        &state.supervisor,
        "manual",
        force,
        session_id.as_deref(),
    )
    .await;

    let added = res.get("added_count").and_then(|v| v.as_u64()).unwrap_or(0);
    if added > 0 {
        let _ = state.events_tx.send(json!({
            "type": "memory_silent_extracted",
            "payload": {
                "added_count": added,
                "sessions_scanned": res.get("sessions_scanned").cloned().unwrap_or(json!(0)),
                "sessions_extracted": res.get("sessions_extracted").cloned().unwrap_or(json!(0)),
                "last_run_at": res.get("last_run_at").cloned().unwrap_or(Value::Null),
                "trigger": "manual",
            }
        }));
    }
    Json(res).into_response()
}

async fn api_list_themes(State(state): State<AppState>) -> Response {
    Json(themes::list_themes_json(&state.data_dir)).into_response()
}

async fn api_get_active_theme(State(state): State<AppState>) -> Response {
    let active = themes::get_active_theme(&state.data_dir);
    Json(json!({ "active": active })).into_response()
}

async fn api_apply_theme(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    match themes::apply_theme(&state.data_dir, &body) {
        Ok(active) => {
            let _ = state.events_tx.send(json!({
                "type": "theme_updated",
                "payload": { "active": active }
            }));
            Json(json!({ "ok": true, "active": active })).into_response()
        }
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "invalid_theme", e),
    }
}

async fn api_save_theme(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let should_apply = body.get("apply").and_then(|v| v.as_bool()).unwrap_or(false);
    match themes::save_custom_theme(&state.data_dir, &body) {
        Ok((theme, active)) => {
            if should_apply || active.custom_theme_id.as_deref() == Some(theme.id.as_str()) {
                let _ = state.events_tx.send(json!({
                    "type": "theme_updated",
                    "payload": { "active": active, "theme_id": theme.id }
                }));
            }
            Json(json!({ "ok": true, "theme": theme, "active": active })).into_response()
        }
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "invalid_theme", e),
    }
}

async fn api_delete_theme(
    State(state): State<AppState>,
    AxumPath(theme_id): AxumPath<String>,
) -> Response {
    match themes::delete_custom_theme(&state.data_dir, &theme_id) {
        Ok(active) => {
            let _ = state.events_tx.send(json!({
                "type": "theme_updated",
                "payload": { "active": active, "deleted_theme_id": theme_id }
            }));
            Json(json!({ "ok": true, "deleted": theme_id, "active": active })).into_response()
        }
        Err(e) => {
            let code = if e.contains("not found") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            structured_error(code, "theme_delete_failed", e)
        }
    }
}

async fn api_reset_theme(State(state): State<AppState>) -> Response {
    match themes::reset_theme(&state.data_dir) {
        Ok(active) => {
            let _ = state.events_tx.send(json!({
                "type": "theme_updated",
                "payload": { "active": active, "reset": true }
            }));
            Json(json!({ "ok": true, "active": active })).into_response()
        }
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "theme_reset_failed", e),
    }
}

async fn api_generate_theme(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let prompt_text = body
        .get("prompt")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if prompt_text.is_empty() {
        return structured_error(StatusCode::BAD_REQUEST, "bad_request", "prompt is required");
    }
    let apply = body.get("apply").and_then(|v| v.as_bool()).unwrap_or(true);
    let explicit_pid = body
        .get("provider_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let pid = explicit_pid.unwrap_or_else(|| {
        if auth::is_test_mode(&state.data_dir) {
            "mock-acp".to_string()
        } else {
            state
                .supervisor
                .resolve_default_provider_id(None)
                .unwrap_or_else(|_| "mock-acp".to_string())
        }
    });

    let gen_prompt = format!(
        "WF_THEME_GENERATE_V1\n\
你是一个专业 UI 视觉设计师。请根据下面的用户主题需求，生成高对比度、可读性良好的 Orlo 主题配置。\n\
严格要求：仅输出一个 ```wf_theme_spec JSON 代码块，字段包含：\n\
- id (小写英文短横线 slug), name, description, base_style (apple|google|soft|graphite), mode (dark|light)\n\
- custom_colors: {{ light: {{ background, foreground, accent }}, dark: {{ background, foreground, accent }} }} (6位 #RRGGBB 十六进制)\n\
- tokens: 仅限安全 CSS 变量 (--bg, --bg-elev, --panel, --text, --accent, --accent-soft 等)，禁止 url()/javascript:/分号。\n\n\
THEME_REQUEST: {}",
        prompt_text
    );

    let reply = match state
        .supervisor
        .run_one_shot_acp_prompt(Some(&pid), &gen_prompt, &state.data_dir, 45)
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return structured_error(
                StatusCode::BAD_GATEWAY,
                "theme_generate_failed",
                format!("Agent theme generation failed: {}", e.message),
            );
        }
    };

    let Some(mut spec) = themes::parse_theme_spec_from_text(&reply) else {
        return structured_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_theme_spec",
            "Agent did not return a valid ```wf_theme_spec JSON block",
        );
    };
    if let Some(obj) = spec.as_object_mut() {
        obj.insert("apply".to_string(), json!(apply));
        obj.insert("source".to_string(), json!("agent"));
    }

    match themes::save_custom_theme(&state.data_dir, &spec) {
        Ok((theme, active)) => {
            if apply {
                let _ = state.events_tx.send(json!({
                    "type": "theme_updated",
                    "payload": { "active": active, "theme_id": theme.id }
                }));
            }
            Json(json!({
                "ok": true,
                "provider_id": pid,
                "theme": theme,
                "active": active,
                "raw_reply": reply,
            }))
            .into_response()
        }
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "invalid_theme", e),
    }
}

async fn api_list_theme_wallpapers(State(state): State<AppState>) -> Response {
    let items = themes::list_wallpapers(&state.data_dir);
    Json(json!({ "wallpapers": items })).into_response()
}

async fn api_upload_theme_wallpaper(
    State(state): State<AppState>,
    Query(q): Query<UploadAttachmentQuery>,
    bytes: Bytes,
) -> Response {
    if bytes.is_empty() {
        return structured_error(StatusCode::BAD_REQUEST, "empty_upload", "上传背景图不能为空");
    }
    let fname = q
        .filename
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("wallpaper.png")
        .to_string();
    let dir = state.data_dir.clone();
    let data = bytes.to_vec();
    match tokio::task::spawn_blocking(move || themes::save_wallpaper_bytes(&dir, &fname, &data)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::BAD_REQUEST, "invalid_wallpaper", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

async fn api_get_theme_wallpaper(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    let (path, mime) = match themes::resolve_wallpaper_path(&state.data_dir, &filename) {
        Ok(pair) => pair,
        Err(e) => {
            let status = if e.contains("not found") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            return structured_error(status, "wallpaper_not_found", e);
        }
    };
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(e) => return structured_error(StatusCode::INTERNAL_SERVER_ERROR, "io_error", e.to_string()),
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=86400"),
    );
    (StatusCode::OK, headers, bytes).into_response()
}

async fn api_delete_theme_wallpaper(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    match themes::delete_wallpaper(&state.data_dir, &filename) {
        Ok(_) => Json(json!({ "ok": true, "deleted": filename })).into_response(),
        Err(e) => {
            let status = if e.contains("not found") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            structured_error(status, "wallpaper_delete_failed", e)
        }
    }
}

async fn api_events(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.events_tx.subscribe();
    let initial = stream::once(async {
        Ok::<Event, Infallible>(
            Event::default().data(json!({ "type": "connected", "engine": "rust-native" }).to_string()),
        )
    });
    let updates = stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(val) => {
                    return Some((Ok::<Event, Infallible>(Event::default().data(val.to_string())), rx));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    let merged = futures_util::stream::select(initial, updates);
    Sse::new(merged).keep_alive(KeepAlive::new().interval(Duration::from_secs(20)).text("keepalive"))
}

fn is_hop_by_hop(name: &HeaderName) -> bool {
    let low = name.as_str().to_ascii_lowercase();
    matches!(
        low.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "content-length"
    )
}

fn should_strip_outbound_header(name: &HeaderName) -> bool {
    if is_hop_by_hop(name) {
        return true;
    }
    let low = name.as_str().to_ascii_lowercase();
    matches!(
        low.as_str(),
        "authorization"
            | "cookie"
            | "forwarded"
            | "x-forwarded-for"
            | "x-forwarded-host"
            | "x-forwarded-proto"
    )
}

async fn forward_to_upstream(
    state: &AppState,
    target: &UpstreamTarget,
    method: Method,
    path: &str,
    query: Option<&str>,
    req_headers: &HeaderMap,
    body: Body,
) -> Response {
    if !is_loopback_upstream(&target.base_url) {
        return structured_error(
            StatusCode::FORBIDDEN,
            "forbidden_upstream",
            "Refusing to proxy to non-loopback upstream URL",
        );
    }
    if !is_safe_proxy_path(path) {
        return structured_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "Invalid proxy request path",
        );
    }

    let base = target.base_url.trim().trim_end_matches('/');
    let clean_query = strip_token_query(query);
    let url = match clean_query {
        Some(q) => format!("{}{}?{}", base, path, q),
        None => format!("{}{}", base, path),
    };

    let req_bytes = match to_bytes(body, 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => {
            return structured_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "body_read_error",
                format!("Failed to read request body: {}", e),
            );
        }
    };

    let req_method = match reqwest::Method::from_bytes(method.as_str().as_bytes()) {
        Ok(m) => m,
        Err(_) => {
            return structured_error(StatusCode::BAD_REQUEST, "bad_method", "Unsupported HTTP method");
        }
    };

    let mut builder = state.http_client.request(req_method, &url);
    for (name, val) in req_headers.iter() {
        if should_strip_outbound_header(name) {
            continue;
        }
        if let Ok(rn) = reqwest::header::HeaderName::from_bytes(name.as_str().as_bytes()) {
            if let Ok(rv) = reqwest::header::HeaderValue::from_bytes(val.as_bytes()) {
                builder = builder.header(rn, rv);
            }
        }
    }
    if let Some(ref up_tok) = target.token {
        if !up_tok.trim().is_empty() {
            builder = builder.header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {}", up_tok.trim()),
            );
        }
    }
    if !req_bytes.is_empty() {
        builder = builder.body(req_bytes);
    }

    let upstream_resp = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            return structured_error(
                StatusCode::BAD_GATEWAY,
                "upstream_unreachable",
                format!("Upstream proxy request failed: {}", e),
            );
        }
    };

    let status = StatusCode::from_u16(upstream_resp.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let mut resp_builder = Response::builder().status(status);
    for (name, val) in upstream_resp.headers().iter() {
        if let Ok(hn) = HeaderName::from_bytes(name.as_str().as_bytes()) {
            if is_hop_by_hop(&hn) {
                continue;
            }
            if let Ok(hv) = HeaderValue::from_bytes(val.as_bytes()) {
                resp_builder = resp_builder.header(hn, hv);
            }
        }
    }

    let byte_stream = upstream_resp.bytes_stream();
    resp_builder
        .body(Body::from_stream(byte_stream))
        .unwrap_or_else(|_| {
            structured_error(
                StatusCode::BAD_GATEWAY,
                "proxy_build_error",
                "Failed to build proxy response",
            )
        })
}

async fn fallback_handler(State(state): State<AppState>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if !path.starts_with("/api/") {
        return structured_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Route not found: {}", path),
        );
    }
    if !is_safe_proxy_path(&path) {
        return structured_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "Invalid proxy request path",
        );
    }
    let query = req.uri().query().map(String::from);
    let method = req.method().clone();
    let headers = req.headers().clone();
    let body = req.into_body();

    match state.upstream.resolve().await {
        Ok(None) => structured_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "sidecar_disabled",
            "该功能尚未迁入纯 Rust 引擎且当前处于 sidecar_mode=off",
        ),
        Err(e) => structured_error(StatusCode::BAD_GATEWAY, "sidecar_start_failed", e),
        Ok(Some(target)) => {
            forward_to_upstream(&state, &target, method, &path, query.as_deref(), &headers, body)
                .await
        }
    }
}

pub fn build_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _req| {
            origin.to_str().map(is_allowed_origin).unwrap_or(false)
        }))
        .allow_credentials(true)
        .allow_methods(AllowMethods::mirror_request())
        .allow_headers(AllowHeaders::mirror_request());

    Router::new()
        // Static SPA & assets
        .route("/", get(serve_index))
        .route("/assets/{*asset_path}", get(serve_asset))
        .route("/favicon.ico", get(serve_favicon))
        // Health & Overview
        .route("/api/health", get(api_health))
        .route("/api/overview", get(api_overview))
        // Projects, Git Worktrees, Diff & Quick Actions (Batch 6)
        .route("/api/projects", get(api_list_projects).post(api_add_project))
        .route(
            "/api/projects/{project_id}/worktrees",
            get(api_list_worktrees)
                .post(api_create_worktree)
                .delete(api_delete_worktree),
        )
        .route("/api/projects/{project_id}/diff", get(api_get_project_diff))
        .route(
            "/api/projects/{project_id}/diff/files",
            get(api_list_project_diff_files),
        )
        .route(
            "/api/projects/{project_id}/diff/file",
            get(api_get_project_diff_file),
        )
        .route(
            "/api/projects/{project_id}/diff/revert",
            post(api_revert_project_diff_file),
        )
        .route(
            "/api/projects/{project_id}/quick-actions/{action_id}/run",
            post(api_run_quick_action),
        )
        // Settings, Env Probe, Notifications, Plugins & MCP (Batch 6)
        .route("/api/logs/download", get(api_download_logs))
        .route("/api/diagnostics/env", get(api_diagnostics_env))
        .route("/api/settings", get(api_get_settings).put(api_update_settings))
        .route("/api/settings/open-dir", post(api_open_local_dir))
        // R1: Unified CLI/ACP Auth Probe & Login Launcher
        .route("/api/auth/providers", get(api_auth_providers))
        .route("/api/auth/check", post(api_auth_check))
        .route("/api/auth/login", post(api_auth_login))
        // R5: Open Theme API & Local Wallpapers
        .route("/api/themes", get(api_list_themes).post(api_save_theme))
        .route(
            "/api/themes/active",
            get(api_get_active_theme).put(api_apply_theme),
        )
        .route("/api/themes/apply", post(api_apply_theme))
        .route("/api/themes/reset", post(api_reset_theme))
        .route("/api/themes/generate", post(api_generate_theme))
        .route(
            "/api/themes/wallpapers",
            get(api_list_theme_wallpapers)
                .post(api_upload_theme_wallpaper)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route(
            "/api/themes/wallpapers/{filename}",
            get(api_get_theme_wallpaper).delete(api_delete_theme_wallpaper),
        )
        .route("/api/themes/{theme_id}", delete(api_delete_theme))
        .route("/api/notifications/history", get(api_notifications_history))
        .route("/api/notifications/test", post(api_notifications_test))
        .route("/api/internal/notify", post(api_internal_notify))
        .route("/api/plugins", get(api_list_plugins).post(api_upsert_plugin))
        .route("/api/plugins/import", post(api_import_plugins))
        .route("/api/plugins/serialkit/start", post(api_start_serialkit))
        .route(
            "/api/plugins/{tool_id}",
            patch(api_patch_plugin).delete(api_delete_plugin),
        )
        .route("/api/plugins/{tool_id}/proxy", any(api_plugin_proxy_root))
        .route("/api/plugins/{tool_id}/proxy/{*subpath}", any(api_plugin_proxy))
        .route("/api/plugins/{tool_id}/bridge", post(api_plugin_bridge))
        .route("/api/plugins/{tool_id}/client.js", get(api_plugin_client_js))
        .route("/api/plugins/{tool_id}/dsh/config", get(api_plugin_dsh_config))
        .route(
            "/api/plugins/{tool_id}/dsh/agent",
            get(api_plugin_dsh_agent_get).post(api_plugin_dsh_agent_post),
        )
        .route("/api/plugins/{tool_id}/dsh/op", post(api_plugin_dsh_op))
        .route("/api/plugins/{tool_id}/dsh/{*subpath}", any(api_plugin_dsh_fallback))
        .route(
            "/api/mcp-servers",
            get(api_list_mcp_servers).post(api_upsert_mcp_server),
        )
        .route("/api/mcp-servers/import", post(api_import_mcp_servers))
        .route(
            "/api/mcp-servers/{name}",
            patch(api_patch_mcp_server).delete(api_delete_mcp_server),
        )
        // Tool Packs (Batch 6)
        .route(
            "/api/tool-packs",
            get(api_list_tool_packs).post(api_create_tool_pack),
        )
        .route(
            "/api/tool-packs/{pack_id}",
            patch(api_patch_tool_pack).delete(api_delete_tool_pack),
        )
        .route("/api/tool-packs/resolve", post(api_resolve_tool_packs))
        // Usage & Quota Providers (Batch 6)
        .route("/api/usage/quotas", get(api_get_usage_quotas))
        .route(
            "/api/usage/providers",
            get(api_list_usage_providers).post(api_upsert_usage_provider),
        )
        .route(
            "/api/usage/providers/{provider_id}",
            delete(api_delete_usage_provider),
        )
        .route(
            "/api/usage/providers/{provider_id}/test",
            post(api_test_usage_provider),
        )
        .route("/api/usage/quotas/push", post(api_push_usage_quotas))
        // Threads & Pure-Rust ACP Supervisor (Batch 5b)
        .route("/api/threads", get(api_list_threads).post(api_create_thread))
        .route(
            "/api/attachments",
            post(api_upload_chat_attachment).layer(DefaultBodyLimit::max(20 * 1024 * 1024)),
        )
        .route("/api/attachments/{stored_name}", get(api_get_chat_attachment))
        .route(
            "/api/threads/{session_id}",
            patch(api_rename_thread).delete(api_delete_thread),
        )
        .route("/api/supervisor/providers", get(api_list_providers))
        .route(
            "/api/acp/providers",
            get(api_list_providers).post(api_upsert_provider),
        )
        .route(
            "/api/acp/providers/{provider_id}",
            patch(api_patch_provider).delete(api_delete_provider),
        )
        .route(
            "/api/acp/providers/{provider_id}/test",
            post(api_test_provider),
        )
        .route(
            "/api/supervisor/sessions/{session_id}",
            get(api_get_supervisor_session).delete(api_close_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/resume",
            post(api_resume_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/switch-provider",
            post(api_switch_supervisor_provider),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/events",
            get(api_list_supervisor_session_events),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/prompt",
            post(api_prompt_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/cancel",
            post(api_cancel_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/permissions/{request_id}",
            post(api_resolve_supervisor_permission),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/config",
            post(api_set_supervisor_config),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/policy",
            post(api_set_supervisor_policy),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/rewind",
            post(api_rewind_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/apply-patch",
            post(api_apply_supervisor_patch),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/stream",
            get(api_stream_supervisor_session),
        )
        // Batch 8: Runs, Artifacts, Locks, Proposals, Inbox, Run Supervisor & Tracker
        .route("/api/runs", get(api_list_runs).post(api_start_run))
        .route("/api/runs/{run_id}", get(api_get_run).delete(api_delete_run))
        .route("/api/runs/{run_id}/approve", post(api_approve_run))
        .route("/api/runs/{run_id}/retry", post(api_retry_run))
        .route("/api/runs/{run_id}/cancel", post(api_cancel_run))
        .route(
            "/api/runs/{run_id}/rerun-from/{step_id}",
            post(api_rerun_from_step),
        )
        .route(
            "/api/runs/{run_id}/artifacts/{artifact_id}",
            get(api_download_artifact),
        )
        .route(
            "/api/runs/{run_id}/uploads",
            post(api_upload_run_artifact).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .route(
            "/api/runs/{run_id}/supervisor/sessions",
            get(api_list_run_supervisor_sessions).post(api_create_run_supervisor_session),
        )
        .route(
            "/api/runs/{run_id}/tracker/session",
            post(api_run_tracker_session),
        )
        .route(
            "/api/runs/{run_id}/tracker/auto-track",
            post(api_run_tracker_auto_track),
        )
        .route(
            "/api/runs/{run_id}/tracker/review",
            post(api_run_tracker_review),
        )
        .route("/api/locks", get(api_list_locks).post(api_acquire_lock))
        .route("/api/locks/renew", post(api_renew_lock))
        .route("/api/locks/prune", post(api_prune_locks))
        .route("/api/locks/{*resource}", delete(api_release_lock))
        .route("/api/proposals", get(api_list_proposals))
        .route(
            "/api/proposals/{proposal_id}/review",
            post(api_review_proposal),
        )
        .route("/api/harness/tree", get(api_get_harness_tree))
        .route("/api/runs/{run_id}/evolve", post(api_evolve_run))
        .route(
            "/api/runs/{run_id}/harness-ledger",
            get(api_get_run_harness_ledger),
        )
        .route("/api/programs", get(api_list_programs).post(api_create_program))
        .route(
            "/api/programs/{program_id}",
            get(api_get_program).delete(api_delete_program),
        )
        .route("/api/programs/{program_id}/dispatch", post(api_dispatch_program))
        .route("/api/programs/{program_id}/board", post(api_convene_program_board))
        .route(
            "/api/programs/{program_id}/board/{review_id}/decide",
            post(api_decide_program_board),
        )
        .route("/api/programs/{program_id}/evolve", post(api_evolve_program))
        .route("/api/inbox", get(api_get_inbox))
        // Batch 8: Bots, Webhooks & Bot Swarm
        .route("/api/bots", get(api_list_bots).post(api_create_bot))
        .route("/api/bots/templates", get(api_list_bot_templates))
        .route("/api/bots/feed", get(api_list_bot_feed))
        .route("/api/bots/runs", get(api_list_bot_runs))
        .route("/api/bots/generate-draft", post(api_generate_bot_draft))
        .route(
            "/api/bots/{bot_id}",
            put(api_update_bot).delete(api_delete_bot),
        )
        .route("/api/bots/{bot_id}/toggle", post(api_toggle_bot))
        .route("/api/bots/{bot_id}/trigger", post(api_trigger_bot))
        .route("/api/bots/{bot_id}/dry-run", post(api_dry_run_bot))
        .route("/api/webhooks/{bot_id}", post(api_bot_webhook))
        .route("/api/swarm/runs/{run_id}", get(api_get_swarm_run))
        .route("/api/swarm/runs/{run_id}/spawn", post(api_spawn_swarm_bot))
        .route("/api/swarm/runs/{run_id}/control", post(api_control_swarm))
        // Batch 7: Workflows, Declarative Graph IR, Skills & Studio Copilot
        .route("/api/workflows", get(api_list_workflows).post(api_create_workflow))
        .route("/api/workflows/reload", post(api_reload_workflows))
        .route("/api/graphs", get(api_list_graphs).post(api_create_graph))
        .route("/api/graphs/validate", post(api_validate_graph))
        .route("/api/graphs/import-skill", post(api_import_skill))
        .route(
            "/api/graphs/{workflow_id}",
            get(api_get_graph).put(api_save_graph).delete(api_delete_graph),
        )
        .route("/api/skills", get(api_list_skills))
        .route("/api/skills/{skill_name}", get(api_get_skill_detail))
        .route("/api/copilot/sessions", post(api_create_copilot_session))
        .route(
            "/api/copilot/sessions/{session_id}",
            get(api_get_copilot_session).delete(api_close_copilot_session),
        )
        .route(
            "/api/copilot/sessions/{session_id}/chat",
            post(api_chat_copilot_session),
        )
        .route(
            "/api/copilot/sessions/{session_id}/cancel",
            post(api_cancel_copilot_session),
        )
        .route(
            "/api/copilot/sessions/{session_id}/config",
            post(api_config_copilot_session),
        )
        .route(
            "/api/copilot/sessions/{session_id}/stream",
            get(api_stream_copilot_session),
        )
        // Batch 7: Multi-ACP Orchestrator
        .route("/api/orchestrator/catalog", get(api_orchestrator_catalog))
        .route("/api/orchestrator/profiles", get(api_orchestrator_profiles))
        .route(
            "/api/orchestrator/profiles/{profile_id}",
            put(api_orchestrator_upsert_profile).delete(api_orchestrator_delete_profile),
        )
        .route("/api/orchestrator/default", post(api_orchestrator_set_default))
        .route(
            "/api/orchestrator/session/{session_id}/profile",
            post(api_orchestrator_set_session_profile),
        )
        .route("/api/orchestrator/delegate", post(api_orchestrator_delegate))
        .route("/api/orchestrator/fanout", post(api_orchestrator_fanout))
        .route("/api/orchestrator/dispatch", post(api_orchestrator_dispatch))
        // Batch 7: FTS5 Bi-temporal Memory Bank
        .route("/api/memories", get(api_list_memories).post(api_create_memory))
        .route("/api/memories/stats", get(api_memory_stats))
        .route("/api/memories/search", post(api_search_memories))
        .route(
            "/api/memories/{memory_id}",
            patch(api_update_memory).delete(api_delete_memory),
        )
        .route(
            "/api/memories/{memory_id}/invalidate",
            post(api_invalidate_memory),
        )
        .route(
            "/api/memories/{memory_id}/restore",
            post(api_restore_memory),
        )
        .route(
            "/api/memories/extract/{session_id}",
            post(api_extract_memory),
        )
        // R4: Active Agent & Scheduled Silent Memory Extraction
        .route("/api/memories/extract-agent", post(api_extract_memory_agent))
        .route(
            "/api/memories/silent-extract/status",
            get(api_silent_extract_status),
        )
        .route(
            "/api/memories/silent-extract/config",
            put(api_silent_extract_update_config),
        )
        .route(
            "/api/memories/silent-extract/tick",
            post(api_silent_extract_tick),
        )
        // Diagnostics, FS, Logs
        .route("/api/diagnostics/perf", get(api_diagnostics_perf))
        .route("/api/diagnostics/cleanup", post(api_diagnostics_cleanup))
        .route("/api/fs/browse", get(api_fs_browse))
        .route("/api/logs", get(api_get_logs).delete(api_clear_logs))
        // Global SSE
        .route("/api/events", get(api_events))
        // Transparent streaming reverse proxy for unmigrated routes (including unmigrated methods on shared paths)
        .fallback(fallback_handler)
        .method_not_allowed_fallback(fallback_handler)
        .layer(middleware::from_fn_with_state(state.clone(), auth_middleware))
        .layer(cors)
        .with_state(state)
}

/// Starts the Axum server on a pre-bound `std::net::TcpListener`, plus the background SQLite watcher.
pub async fn start_on_listener(
    std_listener: std::net::TcpListener,
    config: ServerConfig,
) -> io::Result<ServerHandle> {
    let local_addr = std_listener.local_addr()?;
    let listener = tokio::net::TcpListener::from_std(std_listener)?;
    let token = config.access_token.unwrap_or_default().trim().to_string();
    let web_dist_dir = config
        .web_dist_dir
        .unwrap_or_else(|| get_web_dist_dir(&config.data_dir));
    let (events_tx, supervisor) = match config.supervisor {
        Some(sup) => (sup.events_sender(), sup),
        None => {
            let (tx, _) = broadcast::channel(256);
            let sup = SupervisorManager::new(config.data_dir.clone(), tx.clone());
            (tx, sup)
        }
    };
    supervisor
        .set_api_endpoint(format!("http://{}", local_addr), token.clone())
        .await;
    let started_at_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    let orchestrator = OrchestratorManager::new(config.data_dir.clone(), Arc::clone(&supervisor));
    let copilot = StudioCopilotManager::new(config.data_dir.clone());
    let copilot_shutdown = Arc::clone(&copilot);
    let notifier = Arc::new(NotifierManager::new(config.data_dir.clone()));
    let swarm = Arc::new(SwarmEngine::new());
    let engine = RunEngine::new(
        config.data_dir.clone(),
        Arc::clone(&supervisor),
        Arc::clone(&swarm),
        events_tx.clone(),
    );
    let bots_mgr = BotManager::new(
        config.data_dir.clone(),
        Arc::clone(&engine),
        Arc::clone(&supervisor),
        Arc::clone(&notifier),
        events_tx.clone(),
    );

    let state = AppState {
        data_dir: config.data_dir.clone(),
        web_dist_dir,
        access_token: token.clone(),
        upstream: config.upstream,
        http_client: reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new()),
        events_tx: events_tx.clone(),
        started_at_unix,
        started_instant: Instant::now(),
        acp_manager: config
            .acp_manager
            .unwrap_or_else(|| Arc::new(NativeAcpManager::new())),
        supervisor,
        engine,
        swarm,
        bots: Arc::clone(&bots_mgr),
        orchestrator,
        copilot,
        notifier,
        plugin_probes: Arc::new(PluginProbeManager::new()),
        plugin_bridges: Arc::new(mcp::PluginBridgePool::new()),
        usage_registry: Arc::new(UsageQuotaRegistry::new_with_auto_discover(
            config.data_dir.clone(),
            !cfg!(test),
        )),
        cli_probe_cache: Arc::new(StdMutex::new(None)),
    };

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    // Background sentinel Bot scheduler loop (cron, file_watch, git_watch).
    tokio::spawn(Arc::clone(&bots_mgr).run_loop(shutdown_tx.subscribe(), 5));

    // R4: Non-intrusive scheduled silent memory extraction background loop.
    let mut silent_shutdown_rx = shutdown_tx.subscribe();
    let silent_dir = config.data_dir.clone();
    let silent_sup = Arc::clone(&state.supervisor);
    let silent_tx = events_tx.clone();
    tokio::spawn(async move {
        let mut last_attempt = Instant::now();
        let mut ticker = tokio::time::interval(Duration::from_secs(10));
        // Consume immediate t=0 tick so startup stays completely idle
        ticker.tick().await;
        loop {
            tokio::select! {
                _ = silent_shutdown_rx.changed() => {
                    if *silent_shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = ticker.tick() => {
                    let cfg = settings::load_memory_extraction_config(&silent_dir);
                    let enabled = cfg.get("silent_enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                    if !enabled {
                        continue;
                    }
                    let interval_sec = cfg
                        .get("interval_sec")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(300)
                        .clamp(10, 86_400);
                    if last_attempt.elapsed() < Duration::from_secs(interval_sec) {
                        continue;
                    }
                    last_attempt = Instant::now();
                    let res = memory::run_silent_extraction_tick(
                        &silent_dir,
                        &silent_sup,
                        "scheduler",
                        false,
                        None,
                    )
                    .await;
                    let added = res.get("added_count").and_then(|v| v.as_u64()).unwrap_or(0);
                    if added > 0 {
                        let _ = silent_tx.send(json!({
                            "type": "memory_silent_extracted",
                            "payload": {
                                "added_count": added,
                                "sessions_scanned": res.get("sessions_scanned").cloned().unwrap_or(json!(0)),
                                "sessions_extracted": res.get("sessions_extracted").cloned().unwrap_or(json!(0)),
                                "last_run_at": res.get("last_run_at").cloned().unwrap_or(Value::Null),
                                "trigger": "scheduler",
                            }
                        }));
                    }
                }
            }
        }
    });

    // Cross-process SQLite `PRAGMA data_version` watcher -> broadcasts `external_db_changed` on SSE.
    let mut watch_shutdown_rx = shutdown_tx.subscribe();
    let watch_dir = config.data_dir.clone();
    let watch_tx = events_tx.clone();
    tokio::spawn(async move {
        let mut watcher = DbVersionWatcher::new(&watch_dir);
        let mut interval = tokio::time::interval(Duration::from_millis(1200));
        loop {
            tokio::select! {
                _ = watch_shutdown_rx.changed() => {
                    if *watch_shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = interval.tick() => {
                    if let Some(ver) = watcher.poll_changed() {
                        let _ = watch_tx.send(json!({
                            "type": "external_db_changed",
                            "source": "rust_sqlite_watcher",
                            "data_version": ver,
                        }));
                    }
                }
            }
        }
    });

    let app = build_router(state);
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                while !*shutdown_rx.borrow() {
                    if shutdown_rx.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await;
        copilot_shutdown.shutdown_all().await;
    });

    Ok(ServerHandle {
        local_addr,
        token,
        shutdown_tx,
        task,
    })
}

#[allow(dead_code)]
fn _unused_hashmap_guard(_: HashMap<String, String>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;
    use std::fs;

    fn make_temp_repo() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ade_srv_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("workflows")).unwrap();
        fs::create_dir_all(dir.join("runs").join("logs")).unwrap();
        fs::create_dir_all(dir.join("runtime").join("web").join("dist").join("assets")).unwrap();
        fs::write(
            dir.join("runtime").join("web").join("dist").join("index.html"),
            "<html>ADE</html>",
        )
        .unwrap();
        fs::write(
            dir.join("runtime").join("web").join("dist").join("assets").join("app.js"),
            "console.log('ok');",
        )
        .unwrap();
        fs::write(
            dir.join("registry").join("projects.json"),
            json!({
                "projects": [{ "id": "self", "name": "Self", "path": "${ORLO_ROOT}" }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("registry").join("tools.json"),
            json!({
                "tools": { "orlo-runtime": { "enabled": true, "label": "Core" } }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            json!({ "acp_providers": {} }).to_string(),
        )
        .unwrap();
        dir
    }

    #[tokio::test]
    async fn auth_cors_spa_and_native_routes_work_without_sidecar() {
        let dir = make_temp_repo();
        let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(
            listener,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some("tok-123".to_string()),
                upstream: Arc::new(StaticUpstream(None)),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let base = handle.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // SPA static & traversal protection & favicon 204
        let idx = client.get(format!("{}/", base)).send().await.unwrap();
        assert_eq!(idx.status(), 200);
        assert!(idx.text().await.unwrap().contains("ADE"));

        let js = client.get(format!("{}/assets/app.js", base)).send().await.unwrap();
        assert_eq!(js.status(), 200);

        let trav = client
            .get(format!("{}/assets/../index.html", base))
            .send()
            .await
            .unwrap();
        assert_eq!(trav.status(), 404);

        let fav = client.get(format!("{}/favicon.ico", base)).send().await.unwrap();
        assert_eq!(fav.status(), 204);

        // Auth enforcement
        let unauth = client.get(format!("{}/api/health", base)).send().await.unwrap();
        assert_eq!(unauth.status(), 401);
        let bad = client
            .get(format!("{}/api/health", base))
            .header("Authorization", "Bearer wrong")
            .send()
            .await
            .unwrap();
        assert_eq!(bad.status(), 401);

        // Valid Bearer auth + CORS allowed localhost
        let ok = client
            .get(format!("{}/api/health", base))
            .header("Authorization", "Bearer tok-123")
            .header("Origin", "http://localhost:5173")
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), 200);
        assert_eq!(
            ok.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("http://localhost:5173")
        );

        // Evil origin rejected (no ACAO header)
        let evil = client
            .get(format!("{}/api/health", base))
            .header("Authorization", "Bearer tok-123")
            .header("Origin", "https://evil.example.com")
            .send()
            .await
            .unwrap();
        assert!(evil.headers().get("access-control-allow-origin").is_none());

        // Webhook route exempt from Bearer auth (native Batch 8 route returns 404 for unknown bot)
        let wh = client
            .post(format!("{}/api/webhooks/demo", base))
            .send()
            .await
            .unwrap();
        assert_eq!(wh.status(), 404);

        // Overview + native CRUD routes work with zero Python
        let ov: Value = client
            .get(format!("{}/api/overview", base))
            .header("Authorization", "Bearer tok-123")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ov["_engine"], "rust-native");
        assert!(ov.get("acp_providers").is_some());
        assert!(ov.get("inbox_count").is_some());

        let created: Value = client
            .post(format!("{}/api/memories", base))
            .header("Authorization", "Bearer tok-123")
            .json(&json!({ "title": "T1", "content": "Hello memory", "importance": 5 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let mid = created["memory"]["id"].as_str().unwrap().to_string();

        let listed: Value = client
            .get(format!("{}/api/memories", base))
            .header("Authorization", "Bearer tok-123")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(listed["memories"].as_array().unwrap().len(), 1);

        let inv = client
            .post(format!("{}/api/memories/{}/invalidate", base, mid))
            .header("Authorization", "Bearer tok-123")
            .send()
            .await
            .unwrap();
        assert_eq!(inv.status(), 200);
        let rst = client
            .post(format!("{}/api/memories/{}/restore", base, mid))
            .header("Authorization", "Bearer tok-123")
            .send()
            .await
            .unwrap();
        assert_eq!(rst.status(), 200);
        let del = client
            .delete(format!("{}/api/memories/{}", base, mid))
            .header("Authorization", "Bearer tok-123")
            .send()
            .await
            .unwrap();
        assert_eq!(del.status(), 200);

        // Unmigrated route returns 503 sidecar_disabled when upstream is None
        let unmig = client
            .get(format!("{}/api/__unmigrated_test", base))
            .header("Authorization", "Bearer tok-123")
            .send()
            .await
            .unwrap();
        assert_eq!(unmig.status(), 503);
        let unmig_body: Value = unmig.json().await.unwrap();
        assert_eq!(unmig_body["code"], "sidecar_disabled");

        handle.shutdown().await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sse_events_watcher_and_streaming_reverse_proxy_work() {
        let dir = make_temp_repo();

        // Create runtime.db before starting watcher
        let db_path = dir.join("runs").join("runtime.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE runs (run_id TEXT PRIMARY KEY, workflow_id TEXT, status TEXT);",
            )
            .unwrap();
        }

        // Mock upstream server exposing JSON + streaming SSE routes guarded by upstream token
        let up_app = Router::new()
            .route(
                "/api/__proxy_test_json",
                get(|headers: HeaderMap| async move {
                    let ok = headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        == Some("Bearer py-tok");
                    if !ok {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "bad up auth" })));
                    }
                    (StatusCode::OK, Json(json!({ "source": "mock-python" })))
                }),
            )
            .route(
                "/api/__proxy_test_post",
                post(|headers: HeaderMap| async move {
                    let ok = headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        == Some("Bearer py-tok");
                    if !ok {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "bad up auth" })));
                    }
                    (StatusCode::OK, Json(json!({ "source": "mock-python-post", "status": "SUCCEEDED" })))
                }),
            )
            .route(
                "/api/__proxy_test_sse",
                get(|| async {
                    let chunks = vec![
                        Ok::<Event, Infallible>(Event::default().data(json!({ "type": "delta", "text": "hello " }).to_string())),
                        Ok::<Event, Infallible>(Event::default().data(json!({ "type": "delta", "text": "world" }).to_string())),
                    ];
                    Sse::new(stream::iter(chunks))
                }),
            );
        let (up_std, up_addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let up_listener = tokio::net::TcpListener::from_std(up_std).unwrap();
        let up_task = tokio::spawn(async move {
            let _ = axum::serve(up_listener, up_app).await;
        });

        let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(
            listener,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some("rust-tok".to_string()),
                upstream: Arc::new(StaticUpstream(Some(UpstreamTarget {
                    base_url: format!("http://{}", up_addr),
                    token: Some("py-tok".to_string()),
                }))),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let base = handle.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. Proxied JSON route injects upstream Bearer token
        let proxied: Value = client
            .get(format!("{}/api/__proxy_test_json", base))
            .header("Authorization", "Bearer rust-tok")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(proxied["source"], "mock-python");

        // 1b. Unmigrated POST proxies cleanly to upstream
        let proxied_post: Value = client
            .post(format!("{}/api/__proxy_test_post", base))
            .header("Authorization", "Bearer rust-tok")
            .json(&json!({ "workflow_id": "demo", "params": {} }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(proxied_post["source"], "mock-python-post");
        assert_eq!(proxied_post["status"], "SUCCEEDED");

        // 2. Proxied streaming SSE route forwards chunks
        let sse_body = client
            .get(format!("{}/api/__proxy_test_sse?token=rust-tok", base))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(sse_body.contains("hello "));
        assert!(sse_body.contains("world"));

        // 3. Native `/api/events` SSE with `?token=` emits connected + external_db_changed on external commit
        let mut resp_stream = client
            .get(format!("{}/api/events?token=rust-tok", base))
            .send()
            .await
            .unwrap()
            .bytes_stream();

        let first = tokio::time::timeout(Duration::from_secs(3), resp_stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(String::from_utf8_lossy(&first).contains("connected"));

        // External writer commits to runtime.db
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO runs (run_id, workflow_id, status) VALUES ('ext_r1', 'wf', 'SUCCEEDED')",
                [],
            )
            .unwrap();
        }

        let got_change = tokio::time::timeout(Duration::from_secs(4), async {
            let mut acc = String::new();
            while let Some(Ok(chunk)) = resp_stream.next().await {
                acc.push_str(&String::from_utf8_lossy(&chunk));
                if acc.contains("external_db_changed") {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        assert!(got_change, "Expected external_db_changed event over SSE");

        // Close the open SSE response stream before awaiting graceful shutdown.
        drop(resp_stream);
        up_task.abort();
        let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn pure_rust_supervisor_http_and_sse_work_with_sidecar_off() {
        let dir = make_temp_repo();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            json!({
                "acp_providers": {
                    "mock-acp": {
                        "enabled": true,
                        "label": "Rust Mock",
                        "command": "orlo",
                        "args": ["mock-acp"],
                        "multiplex": true,
                        "pass_mcp_servers": false,
                        "startup_timeout_sec": 10
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(
            listener,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some("rust-only-tok".to_string()),
                upstream: Arc::new(StaticUpstream(None)), // sidecar_mode = off (0 Python processes!)
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let base = handle.base_url();
        let hdr = ("Authorization", "Bearer rust-only-tok");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. Create daily thread in pure Rust
        let created: Value = client
            .post(format!("{}/api/threads", base))
            .header(hdr.0, hdr.1)
            .json(&json!({
                "provider_id": "mock-acp",
                "title": "Pure Rust Chat",
                "project_id": "self",
                "permission_policy": "auto_safe_all",
                "supervision_mode": "dev"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();
        assert_eq!(created["_engine"], "rust-native");

        // 2. Open SSE stream and verify snapshot arrives
        let mut sse = client
            .get(format!("{}/api/supervisor/sessions/{}/stream?token=rust-only-tok", base, sid))
            .send()
            .await
            .unwrap()
            .bytes_stream();
        let first = tokio::time::timeout(Duration::from_secs(3), sse.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(String::from_utf8_lossy(&first).contains("snapshot"));

        // 3. Config switch + policy switch + edit permission prompt + approve
        let cfg_r = client
            .post(format!("{}/api/supervisor/sessions/{}/config", base, sid))
            .header(hdr.0, hdr.1)
            .json(&json!({ "config_id": "model", "value": "mock-deep" }))
            .send()
            .await
            .unwrap();
        assert_eq!(cfg_r.status(), StatusCode::OK);

        let pol_r = client
            .post(format!("{}/api/supervisor/sessions/{}/policy", base, sid))
            .header(hdr.0, hdr.1)
            .json(&json!({ "permission_policy": "ask_all" }))
            .send()
            .await
            .unwrap();
        assert_eq!(pol_r.status(), StatusCode::OK);

        let p_r = client
            .post(format!("{}/api/supervisor/sessions/{}/prompt", base, sid))
            .header(hdr.0, hdr.1)
            .json(&json!({ "text": "please edit main.c" }))
            .send()
            .await
            .unwrap();
        assert_eq!(p_r.status(), StatusCode::OK);

        // Wait until WAITING_PERMISSION shows up
        let mut perm_id = String::new();
        for _ in 0..40 {
            let det: Value = client
                .get(format!("{}/api/supervisor/sessions/{}", base, sid))
                .header(hdr.0, hdr.1)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if let Some(pid) = det["session"]["pending_permissions"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|p| p["request_id"].as_str())
            {
                perm_id = pid.to_string();
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!perm_id.is_empty(), "Expected pending permission request");

        let res_p = client
            .post(format!("{}/api/supervisor/sessions/{}/permissions/{}", base, sid, perm_id))
            .header(hdr.0, hdr.1)
            .json(&json!({ "option_id": "allow_once", "cancelled": false }))
            .send()
            .await
            .unwrap();
        assert_eq!(res_p.status(), StatusCode::OK);

        // 4. Rewind, close, resume, delete
        let rw = client
            .post(format!("{}/api/supervisor/sessions/{}/rewind", base, sid))
            .header(hdr.0, hdr.1)
            .json(&json!({ "from_seq": 3 }))
            .send()
            .await
            .unwrap();
        assert_eq!(rw.status(), StatusCode::OK);

        let cl = client
            .delete(format!("{}/api/supervisor/sessions/{}", base, sid))
            .header(hdr.0, hdr.1)
            .send()
            .await
            .unwrap();
        assert_eq!(cl.status(), StatusCode::OK);

        drop(sse);
        let rs = client
            .post(format!("{}/api/supervisor/sessions/{}/resume", base, sid))
            .header(hdr.0, hdr.1)
            .send()
            .await
            .unwrap();
        assert_eq!(rs.status(), StatusCode::OK);

        let dl = client
            .delete(format!("{}/api/threads/{}", base, sid))
            .header(hdr.0, hdr.1)
            .send()
            .await
            .unwrap();
        assert_eq!(dl.status(), StatusCode::OK);

        let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reverse_proxy_security_hardening_enforced() {
        assert!(is_loopback_upstream("http://127.0.0.1:8765"));
        assert!(is_loopback_upstream("http://localhost:8765/"));
        assert!(is_loopback_upstream("http://[::1]:8765"));
        assert!(!is_loopback_upstream("https://127.0.0.1:8765"));
        assert!(!is_loopback_upstream("http://evil.example.com:8765"));
        assert!(!is_loopback_upstream("http://127.0.0.1@evil.com:8765"));
        assert!(!is_loopback_upstream("http://127.0.0.1:8765/sub"));
        assert!(!is_loopback_upstream("http://169.254.169.254/latest"));

        assert!(is_safe_proxy_path("/api/settings"));
        assert!(!is_safe_proxy_path("/api/../secret"));
        assert!(!is_safe_proxy_path("/api//settings"));
        assert!(!is_safe_proxy_path("/api/foo\\bar"));

        let dir = make_temp_repo();
        // 1. Non-loopback upstream rejected with 403
        let (l_bad, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let h_bad = start_on_listener(
            l_bad,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some("tok".to_string()),
                upstream: Arc::new(StaticUpstream(Some(UpstreamTarget {
                    base_url: "http://example.com:80".to_string(),
                    token: None,
                }))),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let bad_resp = client
            .get(format!("{}/api/__proxy_test_ssrf", h_bad.base_url()))
            .header("Authorization", "Bearer tok")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_resp.status(), StatusCode::FORBIDDEN);
        let _ = tokio::time::timeout(Duration::from_secs(3), h_bad.shutdown()).await;

        // 2. Local upstream verifying: no 302 redirect follow, ?token= stripped, Cookie/XFF stripped
        let up_app = Router::new()
            .route(
                "/api/inspect",
                get(|headers: HeaderMap, req: Request| async move {
                    let q = req.uri().query().unwrap_or("").to_string();
                    Json(json!({
                        "query": q,
                        "has_cookie": headers.contains_key(header::COOKIE),
                        "has_xff": headers.contains_key("x-forwarded-for"),
                        "auth": headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).unwrap_or(""),
                    }))
                }),
            )
            .route(
                "/api/redir",
                get(|| async {
                    (
                        StatusCode::FOUND,
                        [(header::LOCATION, "http://169.254.169.254/latest/meta-data/")],
                        "redirect",
                    )
                }),
            );
        let (up_std, up_addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let up_task = tokio::spawn(async move {
            let _ = axum::serve(tokio::net::TcpListener::from_std(up_std).unwrap(), up_app).await;
        });

        let (l_ok, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let h_ok = start_on_listener(
            l_ok,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some("rust-secret".to_string()),
                upstream: Arc::new(StaticUpstream(Some(UpstreamTarget {
                    base_url: format!("http://{}", up_addr),
                    token: Some("py-secret".to_string()),
                }))),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();

        let insp: Value = client
            .get(format!("{}/api/inspect?token=rust-secret&foo=1", h_ok.base_url()))
            .header("Cookie", "sid=leak")
            .header("X-Forwarded-For", "1.2.3.4")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(insp["query"], "foo=1");
        assert_eq!(insp["has_cookie"], false);
        assert_eq!(insp["has_xff"], false);
        assert_eq!(insp["auth"], "Bearer py-secret");

        let redir_r = client
            .get(format!("{}/api/redir", h_ok.base_url()))
            .header("Authorization", "Bearer rust-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(redir_r.status(), StatusCode::FOUND);

        // Traversal path rejected with 400 (raw URI without client normalization)
        let raw_bad = client
            .get(format!("{}/api/a%2e%2e/b", h_ok.base_url()))
            .header("Authorization", "Bearer rust-secret")
            .send()
            .await
            .unwrap();
        // Wait: encoded %2e%2e is valid literal segment unless normalized; test direct `..` via raw HTTP
        let _ = raw_bad;
        let trav_r = {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut stream = tokio::net::TcpStream::connect(h_ok.local_addr).await.unwrap();
            let req = "GET /api/../secret HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer rust-secret\r\nConnection: close\r\n\r\n";
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf).await;
            String::from_utf8_lossy(&buf).to_string()
        };
        assert!(trav_r.starts_with("HTTP/1.1 400"), "Expected 400 for traversal, got: {}", trav_r);

        up_task.abort();
        let _ = tokio::time::timeout(Duration::from_secs(3), h_ok.shutdown()).await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn batch6_routes_work_end_to_end_with_sidecar_off() {
        let dir = make_temp_repo();
        let repo = dir.join("sample-git");
        fs::create_dir_all(&repo).unwrap();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            json!({
                "acp_providers": {
                    "mock-acp": {
                        "enabled": true,
                        "label": "Rust Mock",
                        "command": "orlo",
                        "args": ["mock-acp"],
                        "multiplex": true,
                        "pass_mcp_servers": false,
                        "startup_timeout_sec": 10
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("registry").join("notifications.json"),
            json!({ "channels": [{ "id": "local", "kind": "log", "enabled": true }] }).to_string(),
        )
        .unwrap();

        for args in [
            vec!["init"],
            vec!["config", "user.name", "Test"],
            vec!["config", "user.email", "test@example.com"],
        ] {
            let st = std::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .status()
                .unwrap();
            assert!(st.success(), "git {:?} failed", args);
        }
        fs::write(repo.join("main.rs"), "fn main() {}\n").unwrap();
        assert!(std::process::Command::new("git")
            .args(["add", "."])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success());
        assert!(std::process::Command::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success());

        let quota_app = Router::new().route(
            "/quota",
            get(|| async {
                Json(json!({
                    "nested": {
                        "buckets": [{ "id": "http_b1", "label": "API", "used": 20, "limit": 100 }]
                    }
                }))
            }),
        );
        let (q_std, q_addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let q_task = tokio::spawn(async move {
            let _ = axum::serve(tokio::net::TcpListener::from_std(q_std).unwrap(), quota_app).await;
        });

        let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(
            listener,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some("b6-tok".to_string()),
                upstream: Arc::new(StaticUpstream(None)),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let base = handle.base_url();
        let auth = ("Authorization", "Bearer b6-tok");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. Projects + Worktrees + Thread with create_worktree_task + Diff + Revert + QuickAction
        let add_p: Value = client
            .post(format!("{}/api/projects", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "id": "demo",
                "name": "Demo",
                "path": repo.to_string_lossy().to_string(),
                "quick_actions": [{ "id": "ping", "label": "Ping", "command": "echo pong-ok" }]
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(add_p["ok"], true);
        assert_eq!(add_p["project"]["is_git"], true);

        let wt_thread: Value = client
            .post(format!("{}/api/threads", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "provider_id": "mock-acp",
                "project_id": "demo",
                "title": "WT Thread",
                "create_worktree_task": "b6-task"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let wt_path = wt_thread["session"]["worktree_path"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(wt_path.contains("runs/worktrees/demo/b6-task"));
        let sid = wt_thread["session"]["session_id"].as_str().unwrap().to_string();

        let wts: Value = client
            .get(format!("{}/api/projects/demo/worktrees", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(wts["worktrees"].as_array().unwrap().len() >= 2);

        fs::write(repo.join("main.rs"), "fn main() { let _x = 1; }\n").unwrap();
        let diff_files: Value = client
            .get(format!("{}/api/projects/demo/diff/files", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(diff_files["files"][0]["path"], "main.rs");

        let diff_full: Value = client
            .get(format!("{}/api/projects/demo/diff", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(diff_full["diff"].as_str().unwrap().contains("let _x = 1"));

        let diff_one: Value = client
            .get(format!("{}/api/projects/demo/diff/file?path=main.rs", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(diff_one["status"], "M");

        let rev = client
            .post(format!("{}/api/projects/demo/diff/revert", base))
            .header(auth.0, auth.1)
            .json(&json!({ "path": "main.rs" }))
            .send()
            .await
            .unwrap();
        assert_eq!(rev.status(), StatusCode::OK);

        let qa: Value = client
            .post(format!("{}/api/projects/demo/quick-actions/ping/run", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(qa["ok"], true);
        assert!(qa["stdout"].as_str().unwrap().contains("pong-ok"));

        let esc_rm = client
            .delete(format!(
                "{}/api/projects/demo/worktrees?worktree_path={}",
                base,
                repo.to_string_lossy()
            ))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap();
        assert_eq!(esc_rm.status(), StatusCode::FORBIDDEN);

        let _ = client
            .delete(format!("{}/api/threads/{}", base, sid))
            .header(auth.0, auth.1)
            .send()
            .await;

        let ok_rm = client
            .delete(format!(
                "{}/api/projects/demo/worktrees?worktree_path={}&force=true",
                base, wt_path
            ))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap();
        assert_eq!(ok_rm.status(), StatusCode::OK);

        // 2. Settings, Env Probe, Logs, Download, Notifications & Internal Notify (auth + SSE)
        let diag: Value = client
            .get(format!("{}/api/diagnostics/env", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(diag["env"]["tools"].get("uv").is_none());

        let set_put: Value = client
            .put(format!("{}/api/settings", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "logging": { "level": "DEBUG" },
                "privacy": { "enabled": true, "redact_keywords": ["CONFIDENTIAL"] }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(set_put["logging"]["level"], "DEBUG");
        assert_eq!(set_put["runtime"]["engine"], "rust-native");

        let logs: Value = client
            .get(format!("{}/api/logs", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(logs.get("total_matched").is_some());
        assert!(logs.get("files").is_some());

        let dl = client
            .get(format!("{}/api/logs/download", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap();
        assert_eq!(dl.status(), StatusCode::OK);
        assert!(dl
            .headers()
            .get(header::CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("orlo.log"));

        let nt: Value = client
            .post(format!("{}/api/notifications/test", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(nt["deliveries"][0]["ok"], true);

        let nh: Value = client
            .get(format!("{}/api/notifications/history", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(nh["history"].as_array().unwrap().len(), 1);

        let unauth_in = client
            .post(format!("{}/api/internal/notify", base))
            .json(&json!({ "event_type": "custom_ev", "payload": { "x": 1 } }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_in.status(), StatusCode::UNAUTHORIZED);

        let mut ev_stream = client
            .get(format!("{}/api/events?token=b6-tok", base))
            .send()
            .await
            .unwrap()
            .bytes_stream();
        let _ = tokio::time::timeout(Duration::from_secs(3), ev_stream.next()).await;

        let ok_in = client
            .post(format!("{}/api/internal/notify", base))
            .header(auth.0, auth.1)
            .json(&json!({ "event_type": "custom_ev", "payload": { "x": 42 } }))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_in.status(), StatusCode::OK);
        let saw_ev = tokio::time::timeout(Duration::from_secs(3), async {
            let mut acc = String::new();
            while let Some(Ok(chunk)) = ev_stream.next().await {
                acc.push_str(&String::from_utf8_lossy(&chunk));
                if acc.contains("custom_ev") {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        assert!(saw_ev, "Expected custom_ev on SSE /api/events");
        drop(ev_stream);

        // 3. Plugins + Overview probe + MCP CRUD (protect orlo-runtime)
        let plugs: Value = client
            .get(format!("{}/api/plugins?probe=false", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(plugs["plugins"].as_array().unwrap().len() >= 1);

        let ov_p: Value = client
            .get(format!("{}/api/overview?probe=true", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ov_p["_engine"], "rust-native");

        let mcp_bad = client
            .post(format!("{}/api/mcp-servers", base))
            .header(auth.0, auth.1)
            .json(&json!({ "name": "orlo-runtime", "command": "evil" }))
            .send()
            .await
            .unwrap();
        assert_eq!(mcp_bad.status(), StatusCode::BAD_REQUEST);

        let mcp_add: Value = client
            .post(format!("{}/api/mcp-servers", base))
            .header(auth.0, auth.1)
            .json(&json!({ "name": "my-mcp", "command": "node", "args": ["s.js"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(mcp_add["ok"], true);
        assert_eq!(
            client
                .patch(format!("{}/api/mcp-servers/my-mcp", base))
                .header(auth.0, auth.1)
                .json(&json!({ "enabled": false }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .delete(format!("{}/api/mcp-servers/my-mcp", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        // 4. Tool Packs CRUD + narrow_only escalation block
        let tps: Value = client
            .get(format!("{}/api/tool-packs", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(tps["packs"].as_array().unwrap().len(), 2);

        let tp_add: Value = client
            .post(format!("{}/api/tool-packs", base))
            .header(auth.0, auth.1)
            .json(&json!({ "id": "pack_custom", "name": "Custom", "risk": "L0" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(tp_add["ok"], true);

        let tp_res: Value = client
            .post(format!("{}/api/tool-packs/resolve", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "canvas_pack_ids": ["pack_readonly_scout"],
                "bot_pack_ids": ["pack_readonly_scout", "pack_worker_core"],
                "inheritance_mode": "narrow_only"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(tp_res["blocked_escalations"], json!(["pack_worker_core"]));
        assert_eq!(
            client
                .patch(format!("{}/api/tool-packs/pack_custom", base))
                .header(auth.0, auth.1)
                .json(&json!({ "name": "Custom2" }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .delete(format!("{}/api/tool-packs/pack_custom", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        // 5. Usage Quotas (manual_push + live local http_json provider)
        let up_http = client
            .post(format!("{}/api/usage/providers", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "id": "mock-http",
                "label": "Mock HTTP",
                "kind": "http_json",
                "url": format!("http://{}/quota", q_addr),
                "json_path": "nested.buckets"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(up_http.status(), StatusCode::OK);

        let push_r = client
            .post(format!("{}/api/usage/quotas/push", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "provider_id": "push-demo",
                "buckets": [{ "id": "w", "left_percent": 66 }]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(push_r.status(), StatusCode::OK);

        let quotas: Value = client
            .get(format!("{}/api/usage/quotas?refresh=true", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let groups = quotas["groups"].as_array().unwrap();
        assert!(groups
            .iter()
            .any(|g| g["provider_id"] == "mock-http" && g["buckets"][0]["left_percent"] == 80.0));
        assert!(groups
            .iter()
            .any(|g| g["provider_id"] == "push-demo" && g["buckets"][0]["left_percent"] == 66.0));

        assert_eq!(
            client
                .post(format!("{}/api/usage/providers/mock-http/test", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .delete(format!("{}/api/usage/providers/mock-http", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        q_task.abort();
        let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn batch7_routes_work_end_to_end_with_sidecar_off() {
        let dir = make_temp_repo();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            serde_json::to_string_pretty(&json!({
                "acp_providers": {
                    "mock-acp": {
                        "label": "Mock ACP",
                        "enabled": true,
                        "builtin_mock": true
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let sk_dir = dir.join("knowledge").join("skills").join("sample-triage");
        fs::create_dir_all(&sk_dir).unwrap();
        fs::write(
            sk_dir.join("SKILL.md"),
            "---\nname: sample-triage\ndescription: Test skill\n---\n\n## Stage 1 分析日志\n解析 .log 并归纳根因。\n\n## 人工确认门\n确认结论。\n",
        )
        .unwrap();

        let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(
            listener,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some("b7-tok".to_string()),
                upstream: Arc::new(StaticUpstream(None)),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let base = handle.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let auth = ("Authorization", "Bearer b7-tok");

        // 1. Memory Bank FTS5 + stats + search + 404 delete
        let created_mem: Value = client
            .post(format!("{}/api/memories", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "title": "波特率默认约定",
                "content": "默认使用 921600 波特率连接 UART1 调试口",
                "scope": "global",
                "kind": "preference",
                "entities": ["UART1"],
                "confidence": 0.9
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(created_mem["ok"], true);
        let mid = created_mem["memory"]["id"].as_str().unwrap().to_string();

        let stats: Value = client
            .get(format!("{}/api/memories/stats", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(stats["active"], 1);

        let search: Value = client
            .post(format!("{}/api/memories/search", base))
            .header(auth.0, auth.1)
            .json(&json!({ "query": "波特率 UART1", "top_k": 5 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(search["memories"].as_array().unwrap().len(), 1);

        assert_eq!(
            client
                .delete(format!("{}/api/memories/nonexistent-id", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .delete(format!("{}/api/memories/{}", base, mid))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        // 2. Orchestrator CRUD + protected 'single' + delegate + fanout + session extract
        let profs: Value = client
            .get(format!("{}/api/orchestrator/profiles", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(profs["default_profile"], "single");
        assert_eq!(
            client
                .delete(format!("{}/api/orchestrator/profiles/single", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            client
                .put(format!("{}/api/orchestrator/profiles/team", base))
                .header(auth.0, auth.1)
                .json(&json!({
                    "name": "Team",
                    "mode": "role_router",
                    "roles": { "critic": { "provider_id": "mock-acp", "supervision_mode": "triage" } }
                }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .post(format!("{}/api/orchestrator/default", base))
                .header(auth.0, auth.1)
                .json(&json!({ "profile_id": "team" }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        let thr: Value = client
            .post(format!("{}/api/threads", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "provider_id": "mock-acp",
                "title": "Orch Parent",
                "orchestrator_profile_id": "team"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let sid = thr["session"]["session_id"].as_str().unwrap().to_string();
        assert_eq!(
            client
                .post(format!("{}/api/orchestrator/session/{}/profile", base, sid))
                .header(auth.0, auth.1)
                .json(&json!({ "profile_id": "team" }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let cat: Value = client
            .get(format!("{}/api/orchestrator/catalog?session_id={}", base, sid))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(cat["active_profile"], "team");
        assert_eq!(cat["multi_agent_approval_enabled"], true);

        // R3 defaults multi_agent_approval_enabled=true; turn it off here to test autonomous delegate/fanout routes
        assert_eq!(
            client
                .put(format!("{}/api/settings", base))
                .header(auth.0, auth.1)
                .json(&json!({ "general": { "multi_agent_approval_enabled": false } }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        let dlg: Value = client
            .post(format!("{}/api/orchestrator/delegate", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "prompt": "quick check",
                "parent_session_id": sid,
                "role": "critic",
                "provider_id": "mock-acp"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dlg["ok"], true);
        assert_eq!(dlg["status"], "completed");

        let fanout: Value = client
            .post(format!("{}/api/orchestrator/fanout", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "parent_session_id": sid,
                "max_concurrency": 2,
                "tasks": [
                    { "label": "t1", "prompt": "a", "provider_id": "mock-acp" },
                    { "label": "t2", "prompt": "b", "provider_id": "mock-acp" }
                ]
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(fanout["ok"], true);
        assert_eq!(fanout["succeeded"], 2);

        let ext_r: Value = client
            .post(format!("{}/api/memories/extract/{}", base, sid))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ext_r["ok"], true);
        assert_eq!(
            client
                .delete(format!("{}/api/orchestrator/profiles/team", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        // 3. Workflows, Graphs, Validation, Scaffold & Skills
        assert_eq!(
            client
                .post(format!("{}/api/workflows", base))
                .header(auth.0, auth.1)
                .json(&json!({ "workflow_id": "../evil", "name": "Bad" }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        let wf_new: Value = client
            .post(format!("{}/api/workflows", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "workflow_id": "my_b7_wf",
                "name": "Batch 7 WF",
                "steps": [
                    { "id": "s1", "name": "S1", "risk": "L0" },
                    { "id": "s2", "name": "S2", "risk": "L0", "parallel_with_prev": true },
                    { "id": "g1", "name": "Approve", "risk": "L2" }
                ]
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(wf_new["ok"], true);
        assert_eq!(wf_new["workflow"]["has_parallel"], true);

        let reloaded: Value = client
            .post(format!("{}/api/workflows/reload", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(reloaded["ok"], true);

        let schema_bad: Value = client
            .post(format!("{}/api/graphs/validate", base))
            .header(auth.0, auth.1)
            .json(&json!({ "wrong": true }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(schema_bad["valid"], false);
        assert_eq!(schema_bad["issues"][0]["code"], "SCHEMA_ERROR");

        let g_get: Value = client
            .get(format!("{}/api/graphs/my_b7_wf", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(g_get["validation"]["valid"], true);
        assert_eq!(
            client
                .put(format!("{}/api/graphs/my_b7_wf", base))
                .header(auth.0, auth.1)
                .json(&g_get["graph"])
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .delete(format!("{}/api/graphs/my_b7_wf", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        let sk_list: Value = client
            .get(format!("{}/api/skills", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(sk_list["skills"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["name"] == "sample-triage"));
        assert_eq!(
            client
                .get(format!("{}/api/skills/sample-triage", base))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let imp: Value = client
            .post(format!("{}/api/graphs/import-skill", base))
            .header(auth.0, auth.1)
            .json(&json!({ "skill_name": "sample-triage", "provider_id": "mock-acp", "use_ai": false }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(imp["validation"]["valid"], true);

        // 4. Studio Copilot over built-in Rust mock-acp + SSE
        let cp: Value = client
            .post(format!("{}/api/copilot/sessions", base))
            .header(auth.0, auth.1)
            .json(&json!({ "provider_id": "mock-acp" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let cid = cp["session_id"].as_str().unwrap().to_string();

        let mut cp_stream = client
            .get(format!("{}/api/copilot/sessions/{}/stream?token=b7-tok", base, cid))
            .send()
            .await
            .unwrap()
            .bytes_stream();
        let first_sse = tokio::time::timeout(Duration::from_secs(3), cp_stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(String::from_utf8_lossy(&first_sse).contains("snapshot"));

        let chat_r: Value = client
            .post(format!("{}/api/copilot/sessions/{}/chat", base, cid))
            .header(auth.0, auth.1)
            .json(&json!({
                "message": "帮我加一个并行扇出节点 foreach",
                "graph": imp["graph"],
                "wait": true
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(chat_r["ok"], true);
        assert_eq!(chat_r["proposal"]["validation"]["valid"], true);
        assert_eq!(
            client
                .post(format!("{}/api/copilot/sessions/{}/config", base, cid))
                .header(auth.0, auth.1)
                .json(&json!({ "config_id": "model", "value": "mock-deep" }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .post(format!("{}/api/copilot/sessions/{}/cancel", base, cid))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        drop(cp_stream);
        assert_eq!(
            client
                .delete(format!("{}/api/copilot/sessions/{}", base, cid))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn batch8_routes_work_end_to_end_with_sidecar_off() {
        let dir = make_temp_repo();
        fs::create_dir_all(dir.join("workflows")).unwrap();
        fs::create_dir_all(dir.join("knowledge")).unwrap();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            json!({
                "acp_providers": {
                    "mock-acp": {
                        "enabled": true,
                        "label": "Rust Mock",
                        "command": "orlo",
                        "args": ["mock-acp"],
                        "multiplex": true,
                        "pass_mcp_servers": false,
                        "startup_timeout_sec": 10
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("workflows").join("demo_b8.graph.json"),
            json!({
                "schema_version": "2.0",
                "id": "demo_b8",
                "name": "Demo B8",
                "nodes": [
                    { "id": "in", "kind": "input", "name": "Input", "config": { "fields": [{ "key": "mode", "type": "string", "default": "bad" }] } },
                    { "id": "s1", "kind": "script", "name": "Step1", "config": {
                        "builtin_op": "template_file",
                        "handover_when": "params.mode == 'bad'",
                        "handover_reason": "need_fix",
                        "output_file": "out.md",
                        "template": "MODE={{params.mode}}"
                    }},
                    { "id": "g1", "kind": "gate", "name": "Gate1", "risk": "L2", "config": { "gate_level": "L2_hard" } }
                ],
                "edges": [
                    { "id": "e1", "source": "in", "target": "s1", "kind": "control" },
                    { "id": "e2", "source": "s1", "target": "g1", "kind": "control" }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(
            listener,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some("tok-b8".to_string()),
                upstream: Arc::new(StaticUpstream(None)),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let base = handle.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let auth = ("Authorization", "Bearer tok-b8");

        // 1. Start run -> pauses WAITING_AI
        let run: Value = client
            .post(format!("{}/api/runs", base))
            .header(auth.0, auth.1)
            .json(&json!({ "workflow_id": "demo_b8", "params": { "mode": "bad" } }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let rid = run["run_id"].as_str().unwrap().to_string();
        assert_eq!(run["status"], "WAITING_AI");

        // 2. Get run (local + ai view)
        let ai_view: Value = client
            .get(format!("{}/api/runs/{}?view=ai", base, rid))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ai_view["run_id"], rid);

        // 3. Create run supervisor session & apply-patch -> moves to WAITING_HUMAN
        let sup: Value = client
            .post(format!("{}/api/runs/{}/supervisor/sessions", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "provider_id": "mock-acp" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let sid = sup["session"]["session_id"].as_str().unwrap().to_string();
        let sup_list: Value = client
            .get(format!("{}/api/runs/{}/supervisor/sessions", base, rid))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sup_list["sessions"].as_array().unwrap().len(), 1);

        let patched: Value = client
            .post(format!("{}/api/supervisor/sessions/{}/apply-patch", base, sid))
            .header(auth.0, auth.1)
            .json(&json!({ "param_patch": { "mode": "good" }, "diagnosis": "fixed" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(patched["ok"], true);
        assert_eq!(patched["run"]["status"], "WAITING_HUMAN");
        let art_id = patched["run"]["artifacts"][0]["artifact_id"].as_str().unwrap().to_string();

        // 4. Download artifact & check inbox
        let art_txt = client
            .get(format!("{}/api/runs/{}/artifacts/{}", base, rid, art_id))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(art_txt, "MODE=good");

        let inbox: Value = client
            .get(format!("{}/api/inbox", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(inbox["total"].as_i64().unwrap() >= 1);

        // 5. Retry must be blocked at WAITING_HUMAN
        let blocked_retry = client
            .post(format!("{}/api/runs/{}/retry", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "param_patch": {}, "diagnosis": "bypass" }))
            .send()
            .await
            .unwrap();
        assert_eq!(blocked_retry.status(), StatusCode::FORBIDDEN);

        // 6. Tracker endpoints
        assert_eq!(
            client
                .post(format!("{}/api/runs/{}/tracker/session", base, rid))
                .header(auth.0, auth.1)
                .json(&json!({ "provider_id": "mock-acp", "auto_track": true }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .post(format!("{}/api/runs/{}/tracker/auto-track", base, rid))
                .header(auth.0, auth.1)
                .json(&json!({ "enabled": false }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .post(format!("{}/api/runs/{}/tracker/review", base, rid))
                .header(auth.0, auth.1)
                .json(&json!({ "provider_id": "mock-acp" }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        // 7. Approve human gate -> SUCCEEDED, then rerun-from, cancel, delete
        let approved: Value = client
            .post(format!("{}/api/runs/{}/approve", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "decision": "approve", "note": "LGTM" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(approved["status"], "SUCCEEDED");
        let rerun: Value = client
            .post(format!("{}/api/runs/{}/rerun-from/s1", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "param_patch": { "mode": "bad" }, "note": "recheck" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rerun["status"], "WAITING_AI");
        let cancelled: Value = client
            .post(format!("{}/api/runs/{}/cancel", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "note": "stop" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(cancelled["status"], "CANCELLED");
        assert_eq!(
            client
                .delete(format!("{}/api/runs/{}", base, rid))
                .header(auth.0, auth.1)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        // 8. Lock release
        let _ = store::acquire_lock(&dir, "lock:port:COM9", "r_hold", "s1", 60).unwrap();
        let rel: Value = client
            .delete(format!("{}/api/locks/lock:port:COM9", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rel["released"], true);

        // 9. Evolution proposal review
        let prop = orlo_core::evolution::EvolutionManager::new(&dir)
            .create_proposal("playbook_rule", "R1", "test", "knowledge/r.json", json!({ "id": "R1" }), None)
            .unwrap();
        let rev: Value = client
            .post(format!("{}/api/proposals/{}/review", base, prop.proposal_id))
            .header(auth.0, auth.1)
            .json(&json!({ "accept": true, "note": "ok" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rev["status"], "ACCEPTED");

        // 10. Bots CRUD, templates, draft, dry-run, trigger, feed, runs, webhook fail-closed 401
        assert_eq!(
            client.get(format!("{}/api/bots/templates", base)).header(auth.0, auth.1).send().await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            client.post(format!("{}/api/bots/generate-draft", base)).header(auth.0, auth.1).json(&json!({ "prompt": "每天9点巡检 ERROR *.log" })).send().await.unwrap().status(),
            StatusCode::OK
        );
        let created_bot: Value = client
            .post(format!("{}/api/bots", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "id": "wh_nosecret",
                "name": "WH NoSecret",
                "trigger": { "kind": "webhook" },
                "target": { "kind": "workflow", "workflow_id": "demo_b8", "params": { "mode": "bad" } }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(created_bot["bot"]["id"], "wh_nosecret");
        // No secret configured -> fail-closed 401!
        assert_eq!(
            client.post(format!("{}/api/webhooks/wh_nosecret", base)).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client.put(format!("{}/api/bots/wh_nosecret", base)).header(auth.0, auth.1).json(&json!({
                "id": "wh_nosecret",
                "name": "WH Secret",
                "trigger": { "kind": "webhook", "webhook_secret": "s3cr3t" },
                "target": { "kind": "workflow", "workflow_id": "demo_b8", "params": { "mode": "bad" } }
            })).send().await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            client.post(format!("{}/api/webhooks/wh_nosecret", base)).header("x-webhook-secret", "wrong").send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client.post(format!("{}/api/webhooks/wh_nosecret", base)).header("x-webhook-secret", "s3cr3t").send().await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            client.post(format!("{}/api/bots/wh_nosecret/toggle", base)).header(auth.0, auth.1).json(&json!({ "enabled": true })).send().await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            client.post(format!("{}/api/bots/wh_nosecret/dry-run", base)).header(auth.0, auth.1).json(&json!({ "sample_text": "ok" })).send().await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            client.post(format!("{}/api/bots/wh_nosecret/trigger", base)).header(auth.0, auth.1).json(&json!({})).send().await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            client.get(format!("{}/api/bots/feed", base)).header(auth.0, auth.1).send().await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            client.get(format!("{}/api/bots/runs", base)).header(auth.0, auth.1).send().await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            client.delete(format!("{}/api/bots/wh_nosecret", base)).header(auth.0, auth.1).send().await.unwrap().status(),
            StatusCode::OK
        );

        // 11. Swarm endpoints
        let sp: Value = client
            .post(format!("{}/api/swarm/runs/sr1/spawn", base))
            .header(auth.0, auth.1)
            .json(&json!({ "name": "Scout", "blueprint_id": "bp1", "mode": "seed", "group_id": "g1" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sp["ok"], true);
        let iid = sp["instance"]["envelope"]["instance_id"].as_str().unwrap().to_string();
        assert_eq!(
            client.get(format!("{}/api/swarm/runs/sr1", base)).header(auth.0, auth.1).send().await.unwrap().status(),
            StatusCode::OK
        );
        let ctrl: Value = client
            .post(format!("{}/api/swarm/runs/sr1/control", base))
            .header(auth.0, auth.1)
            .json(&json!({ "scope": "instance", "target_id": iid, "action": "pause" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ctrl["affected_count"], 1);

        let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn in_process_tauri_handle_lifecycle_and_cors_work() {
        let dir = make_temp_repo();
        let (std_listener, bound_addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let (sup_tx, _) = tokio::sync::broadcast::channel(256);
        let supervisor = SupervisorManager::new(dir.clone(), sup_tx);
        let slot: Arc<StdMutex<Option<ServerHandle>>> = Arc::new(StdMutex::new(None));
        let slot_bg = Arc::clone(&slot);
        let tok = "tauri-life-tok".to_string();
        let cfg = ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(tok.clone()),
            upstream: Arc::new(StaticUpstream(None)),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: Some(supervisor),
        };
        tokio::spawn(async move {
            if let Ok(h) = start_on_listener(std_listener, cfg).await {
                if let Ok(mut g) = slot_bg.lock() {
                    *g = Some(h);
                }
            }
        });

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if slot.lock().ok().and_then(|g| g.as_ref().map(|_| ())).is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(slot.lock().unwrap().is_some(), "ServerHandle was not kept alive");

        let base = format!("http://{}", bound_addr);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let ov_resp = client
            .get(format!("{}/api/overview", base))
            .header("Origin", "http://tauri.localhost")
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap();
        assert_eq!(ov_resp.status(), StatusCode::OK);
        assert_eq!(
            ov_resp
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("http://tauri.localhost")
        );
        let ov: Value = ov_resp.json().await.unwrap();
        assert_eq!(ov["_engine"], "rust-native");

        let pl_resp = client
            .get(format!("{}/api/plugins?probe=false", base))
            .header("Origin", "http://tauri.localhost")
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap();
        assert_eq!(pl_resp.status(), StatusCode::OK);
        assert_eq!(
            pl_resp
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("http://tauri.localhost")
        );
        let pl: Value = pl_resp.json().await.unwrap();
        assert!(pl["plugins"].is_array());

        if let Some(h) = slot.lock().unwrap().take() {
            h.signal_shutdown();
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_artifact_and_range_stream_mp4() {
        let dir = make_temp_repo();
        let tok = "upl-tok".to_string();
        let (std_listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(
            std_listener,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some(tok.clone()),
                upstream: Arc::new(StaticUpstream(None)),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let run = orlo_core::store::RunRecord {
            run_id: "run_mp4_1".to_string(),
            workflow_id: "wf_test".to_string(),
            workflow_version: "1.0.0".to_string(),
            status: "WAITING_HUMAN".to_string(),
            trigger_source: "manual".to_string(),
            params: json!({}),
            current_step_id: Some("gate_1".to_string()),
            created_at: "2026-12-20T00:00:00Z".to_string(),
            started_at: None,
            finished_at: None,
            duration_ms: None,
            summary: String::new(),
            suspend_info: json!({}),
            graph_snapshot: json!({}),
            steps: Vec::new(),
            artifacts: Vec::new(),
            logs: Vec::new(),
        };
        store::save_run(&dir, &run).unwrap();

        let base = handle.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let mp4_bytes = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41".to_vec();
        let up_resp = client
            .post(format!("{}/api/runs/run_mp4_1/uploads?filename=clip.mp4&step_id=gate_1", base))
            .header("Authorization", format!("Bearer {}", tok))
            .body(mp4_bytes.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(up_resp.status(), StatusCode::OK);
        let up_json: Value = up_resp.json().await.unwrap();
        assert_eq!(up_json["kind"], "video");
        assert_eq!(up_json["name"], "clip.mp4");
        let art_id = up_json["artifact_id"].as_str().unwrap();

        let range_resp = client
            .get(format!("{}/api/runs/run_mp4_1/artifacts/{}", base, art_id))
            .header("Authorization", format!("Bearer {}", tok))
            .header("Range", "bytes=0-7")
            .send()
            .await
            .unwrap();
        assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            range_resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("video/mp4")
        );
        assert_eq!(
            range_resp.headers().get("accept-ranges").and_then(|v| v.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(
            range_resp.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some(format!("bytes 0-7/{}", mp4_bytes.len()).as_str())
        );
        let part = range_resp.bytes().await.unwrap();
        assert_eq!(&part[..], &mp4_bytes[0..8]);

        handle.signal_shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn chat_image_attachment_upload_fetch_and_prompt_blocks() {
        let dir = make_temp_repo();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            json!({
                "acp_providers": {
                    "mock-acp": {
                        "enabled": true,
                        "label": "Rust Mock",
                        "command": "orlo",
                        "args": ["mock-acp"],
                        "multiplex": true,
                        "pass_mcp_servers": false,
                        "startup_timeout_sec": 10
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        let tok = "img-tok".to_string();
        let (std_listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(
            std_listener,
            ServerConfig {
                data_dir: dir.clone(),
                access_token: Some(tok.clone()),
                upstream: Arc::new(StaticUpstream(None)),
                web_dist_dir: None,
                acp_manager: None,
                supervisor: None,
            },
        )
        .await
        .unwrap();
        let base = handle.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        // Minimal valid 1x1 transparent PNG
        let png_bytes: Vec<u8> = vec![
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ];
        let up_resp = client
            .post(format!("{}/api/attachments?filename=shot.png", base))
            .header("Authorization", format!("Bearer {}", tok))
            .header("Content-Type", "image/png")
            .body(png_bytes.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(up_resp.status(), StatusCode::OK);
        let att: Value = up_resp.json().await.unwrap();
        assert_eq!(att["mime_type"], "image/png");
        let url_rel = att["url"].as_str().unwrap();

        let get_resp = client
            .get(format!("{}{}", base, url_rel))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap();
        assert_eq!(get_resp.status(), StatusCode::OK);
        assert_eq!(
            get_resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("image/png")
        );
        assert_eq!(get_resp.bytes().await.unwrap().as_ref(), png_bytes.as_slice());

        // Create mock-acp thread and send prompt with attachment
        let thr_resp = client
            .post(format!("{}/api/threads", base))
            .header("Authorization", format!("Bearer {}", tok))
            .json(&json!({
                "provider_id": "mock-acp",
                "title": "Img Test",
                "permission_policy": "auto_safe_all"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(thr_resp.status(), StatusCode::OK);
        let thr: Value = thr_resp.json().await.unwrap();
        let sid = thr["session"]["session_id"].as_str().unwrap();

        let pr_resp = client
            .post(format!("{}/api/supervisor/sessions/{}/prompt", base, sid))
            .header("Authorization", format!("Bearer {}", tok))
            .json(&json!({
                "text": "看看这张图",
                "attachments": [att]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(pr_resp.status(), StatusCode::OK);

        let mut got_ack = false;
        let mut has_user_att = false;
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            let det: Value = client
                .get(format!("{}/api/supervisor/sessions/{}", base, sid))
                .header("Authorization", format!("Bearer {}", tok))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if let Some(evts) = det["events"].as_array() {
                for e in evts {
                    if e["kind"] == "user_message"
                        && e["payload"]["attachments"]
                            .as_array()
                            .map(|a| !a.is_empty())
                            .unwrap_or(false)
                    {
                        has_user_att = true;
                    }
                    if e["kind"] == "assistant_message"
                        && e["payload"]["text"]
                            .as_str()
                            .unwrap_or("")
                            .contains("已接收 1 张图片")
                    {
                        got_ack = true;
                    }
                }
            }
            if got_ack && has_user_att {
                break;
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        assert!(has_user_att, "user_message event missing persisted attachments");
        assert!(got_ack, "mock-acp did not acknowledge received image block");

        let _ = client
            .delete(format!("{}/api/threads/{}", base, sid))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await;
        handle.signal_shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn api_acp_providers_crud_and_direct_cli_thread_e2e() {
        let dir = std::env::temp_dir().join(format!("ade_srv_cli_{}", uuid::Uuid::new_v4()));
        orlo_core::paths::seed_clean_user_data_dir(&dir);

        let script = dir.join("mini_cli.mjs");
        fs::write(
            &script,
            r#"const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('mini-cli 0.9.0'); process.exit(0); }
console.log('CLI_REPLY:' + (args[0] || ''));
"#,
        )
        .unwrap();

        let tok = "prov-crud-tok".to_string();
        let cfg = ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(tok.clone()),
            upstream: Arc::new(StaticUpstream(None)),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        };
        let (listener, addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(listener, cfg).await.unwrap();
        let base = format!("http://{}", addr);
        let client = reqwest::Client::new();

        // 1. Create custom Direct CLI binding via REST
        let create_resp = client
            .post(format!("{}/api/acp/providers", base))
            .header("Authorization", format!("Bearer {}", tok))
            .json(&json!({
                "provider_id": "mini-cli",
                "label": "Mini CLI Test",
                "transport": "cli",
                "command": "node",
                "args": [script.to_string_lossy().to_string(), "{{prompt}}"],
                "prompt_mode": "arg",
                "output_format": "text",
                "version_args": [script.to_string_lossy().to_string(), "--version"],
                "enabled": true
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::OK);
        let created: Value = create_resp.json().await.unwrap();
        assert_eq!(created["ok"], true);
        let has_mini = created["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["provider_id"] == "mini-cli" && p["transport"] == "cli");
        assert!(has_mini);

        // 2. Test probe + real thread conversation if `node` is on PATH
        let test_resp: Value = client
            .post(format!("{}/api/acp/providers/mini-cli/test", base))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if test_resp["ok"] == true {
            assert_eq!(test_resp["transport"], "cli");
            let thr_resp = client
                .post(format!("{}/api/threads", base))
                .header("Authorization", format!("Bearer {}", tok))
                .json(&json!({
                    "provider_id": "mini-cli",
                    "title": "CLI Direct Thread",
                    "initial_prompt": "ping-from-ade"
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(thr_resp.status(), StatusCode::OK);
            let thr: Value = thr_resp.json().await.unwrap();
            let sid = thr["session"]["session_id"].as_str().unwrap();

            let mut got_cli_reply = false;
            let deadline = Instant::now() + Duration::from_secs(8);
            while Instant::now() < deadline {
                let det: Value = client
                    .get(format!("{}/api/supervisor/sessions/{}", base, sid))
                    .header("Authorization", format!("Bearer {}", tok))
                    .send()
                    .await
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if let Some(evts) = det["events"].as_array() {
                    if evts.iter().any(|e| {
                        let txt = e["payload"]["text"].as_str().unwrap_or("");
                        e["kind"] == "assistant_message"
                            && txt.contains("CLI_REPLY:")
                            && txt.contains("ping-from-ade")
                    }) {
                        got_cli_reply = true;
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
            assert!(got_cli_reply, "Direct CLI thread did not emit expected CLI_REPLY");
        }

        // 3. Patch disable & Delete custom provider
        let patch_resp = client
            .patch(format!("{}/api/acp/providers/mini-cli", base))
            .header("Authorization", format!("Bearer {}", tok))
            .json(&json!({ "enabled": false }))
            .send()
            .await
            .unwrap();
        assert_eq!(patch_resp.status(), StatusCode::OK);

        let del_resp = client
            .delete(format!("{}/api/acp/providers/mini-cli", base))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap();
        assert_eq!(del_resp.status(), StatusCode::OK);
        let del_json: Value = del_resp.json().await.unwrap();
        assert!(del_json["providers"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["provider_id"] != "mini-cli"));

        handle.signal_shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn api_plugin_proxy_loopback_forward_and_ssrf_guard() {
        use axum::routing::get;

        // Spawn a tiny local mock plugin server
        let plugin_app = Router::new().route(
            "/api/status",
            get(|| async { Json(json!({ "ok": true, "seq": 42, "active": { "config": { "path": "COM9", "baudRate": 115200 } } })) }),
        );
        let plugin_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let plugin_port = plugin_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(plugin_listener, plugin_app).await;
        });

        let dir = std::env::temp_dir().join(format!("ade_plugin_proxy_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(
            dir.join("registry/tools.json"),
            serde_json::to_string_pretty(&json!({
                "tools": {
                    "mock-local": {
                        "enabled": true,
                        "label": "Mock Local Plugin",
                        "web_url": format!("http://127.0.0.1:{}", plugin_port),
                        "ui": { "surface": ["dock", "floating", "inline"], "renderer": "iframe" }
                    },
                    "remote-evil": {
                        "enabled": true,
                        "label": "Remote Host",
                        "web_url": "https://example.com"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let tok = "proxy-test-tok".to_string();
        let cfg = ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(tok.clone()),
            upstream: Arc::new(StaticUpstream(None)),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        };
        let (listener, addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
        let handle = start_on_listener(listener, cfg).await.unwrap();
        let base = format!("http://{}", addr);
        let client = reqwest::Client::new();

        // 1. Loopback plugin proxy forwards cleanly
        let ok_resp = client
            .get(format!("{}/api/plugins/mock-local/proxy/api/status", base))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), StatusCode::OK);
        let body: Value = ok_resp.json().await.unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["seq"], 42);

        // 2. Non-loopback web_url is blocked by SSRF guard (403)
        let bad_resp = client
            .get(format!("{}/api/plugins/remote-evil/proxy/index.html", base))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_resp.status(), StatusCode::FORBIDDEN);

        // 3. Unknown plugin returns 404
        let missing_resp = client
            .get(format!("{}/api/plugins/no-such-plugin/proxy/api/status", base))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap();
        assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);

        // 4. External plugin toggle (PATCH), import (POST /import), upsert (POST), and delete (DELETE)
        let toggle_off = client
            .patch(format!("{}/api/plugins/mock-local", base))
            .header("Authorization", format!("Bearer {}", tok))
            .json(&json!({ "enabled": false }))
            .send()
            .await
            .unwrap();
        assert_eq!(toggle_off.status(), StatusCode::OK);
        let toggle_body: Value = toggle_off.json().await.unwrap();
        let mock_entry = toggle_body["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["tool_id"] == "mock-local")
            .unwrap();
        assert_eq!(mock_entry["enabled"], false);

        let imp = client
            .post(format!("{}/api/plugins/import", base))
            .header("Authorization", format!("Bearer {}", tok))
            .json(&json!({
                "json": r#"{"tool_id":"imported-demo","label":"Imported Demo","web_url":"http://127.0.0.1:9444","enabled":true}"#
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(imp.status(), StatusCode::OK);
        let imp_body: Value = imp.json().await.unwrap();
        assert_eq!(imp_body["imported_ids"][0], "imported-demo");
        assert!(imp_body["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["tool_id"] == "imported-demo" && p["is_custom"] == true));

        let del = client
            .delete(format!("{}/api/plugins/imported-demo", base))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap();
        assert_eq!(del.status(), StatusCode::OK);
        let del_body: Value = del.json().await.unwrap();
        assert!(!del_body["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["tool_id"] == "imported-demo"));

        handle.signal_shutdown();
        let _ = fs::remove_dir_all(&dir);
    }
}
