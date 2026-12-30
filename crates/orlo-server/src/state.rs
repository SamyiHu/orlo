//! Shared Axum server state, auth/CORS helpers, static SPA handlers, error mappers, and upstream reverse proxy.

#[allow(unused_imports)]
use orlo_core::acp::{
    self, AcpProviderError, AcpProviderPatchInput, AcpProviderUpsertInput, NativeAcpManager,
};
#[allow(unused_imports)]
use orlo_core::auth::{self, AuthError};
#[allow(unused_imports)]
use orlo_core::bots::{self, BotConfig, BotManager};
#[allow(unused_imports)]
use orlo_core::copilot::{CopilotError, StudioCopilotManager};
#[allow(unused_imports)]
use orlo_core::engine::{EngineError, RunEngine};
#[allow(unused_imports)]
use orlo_core::git::{self, AddProjectOpts, GitError};
#[allow(unused_imports)]
use orlo_core::ir::{self, CreateWorkflowInput, IrError};
#[allow(unused_imports)]
use orlo_core::mcp::{
    self, ExternalPluginImportInput, ExternalPluginPatchInput, ExternalPluginUpsertInput, McpError,
    McpServerPatchInput, McpServerUpsertInput, PluginProbeManager,
};
#[allow(unused_imports)]
use orlo_core::memory::{
    self, AgentExtractRequest, MemoryCreateInput, MemorySearchInput, MemoryUpdateInput,
};
#[allow(unused_imports)]
use orlo_core::orchestrator::{DelegateRequest, OrchestratorError, OrchestratorManager};
#[allow(unused_imports)]
use orlo_core::paths::get_web_dist_dir;
#[allow(unused_imports)]
use orlo_core::settings::{self, NotifierManager};
#[allow(unused_imports)]
use orlo_core::skills;
#[allow(unused_imports)]
use orlo_core::store::DbVersionWatcher;
#[allow(unused_imports)]
use orlo_core::supervisor::{CreateThreadOpts, SupervisorError, SupervisorManager};
#[allow(unused_imports)]
use orlo_core::swarm::{SpawnParams, SwarmEngine};
#[allow(unused_imports)]
use orlo_core::themes;
#[allow(unused_imports)]
use orlo_core::tool_packs::{self, EffectiveToolSet, ResolveToolPacksInput, ToolPack, ToolPackError};
#[allow(unused_imports)]
use orlo_core::usage::UsageQuotaRegistry;
#[allow(unused_imports)]
use orlo_core::{services, store, workflows};
#[allow(unused_imports)]
use axum::body::{to_bytes, Body, Bytes};
#[allow(unused_imports)]
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, Request, State};
#[allow(unused_imports)]
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
#[allow(unused_imports)]
use axum::middleware::{self, Next};
#[allow(unused_imports)]
use axum::response::sse::{Event, KeepAlive, Sse};
#[allow(unused_imports)]
use axum::response::{Html, IntoResponse, Response};
#[allow(unused_imports)]
use axum::routing::{any, delete, get, patch, post, put};
#[allow(unused_imports)]
use axum::{Json, Router};
#[allow(unused_imports)]
use futures_util::stream::{self, Stream, StreamExt};
#[allow(unused_imports)]
use serde::Deserialize;
#[allow(unused_imports)]
use serde_json::{json, Value};
#[allow(unused_imports)]
use std::collections::HashMap;
#[allow(unused_imports)]
use std::convert::Infallible;
#[allow(unused_imports)]
use std::future::Future;
#[allow(unused_imports)]
use std::io;
#[allow(unused_imports)]
use std::net::SocketAddr;
#[allow(unused_imports)]
use std::path::{Path, PathBuf};
#[allow(unused_imports)]
use std::pin::Pin;
#[allow(unused_imports)]
use std::sync::{Arc, Mutex as StdMutex};
#[allow(unused_imports)]
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[allow(unused_imports)]
use tokio::sync::{broadcast, watch};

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

#[derive(Deserialize, Default)]
pub(crate) struct BackgroundQuery {
    pub(crate) background: Option<bool>,
}

#[derive(Deserialize, Default)]
pub(crate) struct UploadAttachmentQuery {
    pub(crate) filename: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct EvolveRunBody {
    #[serde(default)]
    pub(crate) mode: Option<String>,
    #[serde(default)]
    pub(crate) k: Option<usize>,
    #[serde(default)]
    pub(crate) provider_id: Option<String>,
    #[serde(default)]
    pub(crate) dry_run: Option<bool>,
    #[serde(default)]
    pub(crate) max_token_cost: Option<u64>,
    #[serde(default)]
    pub(crate) probe_timeout_sec: Option<u64>,
    #[serde(default)]
    pub(crate) verifier_cmd: Option<String>,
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
    pub embedded_browser: Option<Arc<dyn orlo_core::embedded_browser::EmbeddedBrowserHost>>,
}

pub(crate) struct RemoteListenerHandle {
    pub(crate) bind_addr: SocketAddr,
    pub(crate) bind_mode: String,
    pub(crate) shutdown_tx: watch::Sender<bool>,
    pub(crate) task: tokio::task::JoinHandle<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserTokenScope {
    ReadWrite,
    ReadOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopTokenScope {
    ReadWrite,
    ReadOnly,
}

#[derive(Debug, Clone)]
pub(crate) enum PreviewAssetScope {
    ExactFile(PathBuf),
    Directory { root_dir: PathBuf },
}

#[derive(Default)]
pub(crate) struct PreviewAssetRegistry {
    entries: HashMap<String, PreviewAssetScope>,
    order: std::collections::VecDeque<String>,
}

impl PreviewAssetRegistry {
    pub(crate) fn register(&mut self, scope: PreviewAssetScope) -> String {
        let cap_id = format!("pva_{}", uuid::Uuid::new_v4().simple());
        self.entries.insert(cap_id.clone(), scope);
        self.order.push_back(cap_id.clone());
        while self.order.len() > 64 {
            if let Some(old) = self.order.pop_front() {
                self.entries.remove(&old);
            }
        }
        cap_id
    }

    pub(crate) fn has_cap(&self, cap_id: &str) -> bool {
        cap_id.starts_with("pva_") && self.entries.contains_key(cap_id)
    }

    pub(crate) fn resolve(&self, cap_id: &str, rel_path: &str) -> Result<PathBuf, StatusCode> {
        let Some(scope) = self.entries.get(cap_id) else {
            return Err(StatusCode::NOT_FOUND);
        };
        let cleaned = rel_path.trim().trim_start_matches('/');
        if cleaned.is_empty()
            || cleaned.contains('\0')
            || cleaned.contains('\\')
            || cleaned.contains(':')
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        let rel = Path::new(cleaned);
        for comp in rel.components() {
            match comp {
                std::path::Component::Normal(_) => {}
                _ => return Err(StatusCode::FORBIDDEN),
            }
        }
        match scope {
            PreviewAssetScope::ExactFile(target) => {
                let expected_name = target
                    .file_name()
                    .and_then(|s| s.to_str())
                    .ok_or(StatusCode::NOT_FOUND)?;
                if cleaned != expected_name {
                    return Err(StatusCode::FORBIDDEN);
                }
                if orlo_core::git::is_sensitive_preview_file(target) || !target.is_file() {
                    return Err(StatusCode::FORBIDDEN);
                }
                Ok(target.clone())
            }
            PreviewAssetScope::Directory { root_dir } => {
                let candidate = root_dir.join(rel);
                let canon_root = std::fs::canonicalize(root_dir)
                    .unwrap_or_else(|_| orlo_core::git::canonical_for_compare(root_dir));
                let canon_file =
                    std::fs::canonicalize(&candidate).map_err(|_| StatusCode::NOT_FOUND)?;
                if !canon_file.starts_with(&canon_root)
                    || !canon_file.is_file()
                    || orlo_core::git::is_sensitive_preview_file(&canon_file)
                {
                    return Err(StatusCode::FORBIDDEN);
                }
                Ok(canon_file)
            }
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub data_dir: PathBuf,
    pub web_dist_dir: PathBuf,
    pub access_token: String,
    pub browser_rw_token: String,
    pub browser_ro_token: String,
    pub desktop_rw_token: String,
    pub desktop_ro_token: String,
    pub local_port: u16,
    pub remote_listener_only: bool,
    pub(crate) remote_listener: Arc<tokio::sync::Mutex<Option<RemoteListenerHandle>>>,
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
    pub pty: Arc<orlo_core::pty::PtyManager>,
    pub bg_tasks: Arc<orlo_core::background_tasks::BackgroundTaskManager>,
    pub updater: Arc<orlo_core::updater::UpdateManager>,
    pub usage_registry: Arc<UsageQuotaRegistry>,
    pub cli_probe_cache: Arc<StdMutex<Option<Value>>>,
    pub embedded_browser: Option<Arc<dyn orlo_core::embedded_browser::EmbeddedBrowserHost>>,
    pub desktop_use: Arc<dyn orlo_core::desktop_use::DesktopUseHost>,
    pub(crate) preview_assets: Arc<StdMutex<PreviewAssetRegistry>>,
}

pub struct ServerHandle {
    pub local_addr: SocketAddr,
    pub token: String,
    pub browser_rw_token: String,
    pub browser_ro_token: String,
    pub desktop_rw_token: String,
    pub desktop_ro_token: String,
    pub(crate) shutdown_tx: watch::Sender<bool>,
    pub(crate) task: tokio::task::JoinHandle<()>,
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

pub(crate) fn structured_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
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

pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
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

pub(crate) fn is_allowed_origin(origin: &str) -> bool {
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

pub(crate) fn extract_query_param(query: Option<&str>, key: &str) -> Option<String> {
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

pub(crate) fn percent_decode_simple(input: &str) -> String {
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

pub(crate) async fn auth_middleware(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Response {
    let method = req.method().as_str().to_string();
    let path = req.uri().path().to_string();
    if req.method() == Method::OPTIONS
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

    let is_mobile_prefix = provided.starts_with(orlo_core::remote_access::MOBILE_TOKEN_PREFIX);

    // 1. Secondary LAN / Tailscale listener ONLY accepts valid mobile scoped tokens.
    //    Never allows desktop admin access or unauthenticated calls even if main access_token is empty.
    if state.remote_listener_only {
        let cfg = orlo_core::remote_access::load_remote_access_config(&state.data_dir);
        if !cfg.enabled
            || cfg.mobile_token.is_empty()
            || provided.is_empty()
            || !constant_time_eq(&provided, &cfg.mobile_token)
        {
            return structured_error(
                StatusCode::UNAUTHORIZED,
                "mobile_unauthorized",
                "远程签批凭证无效或已被吊销，请在桌面端重新扫码配对",
            );
        }
        if !orlo_core::remote_access::is_mobile_scoped_route_allowed(&method, &path) {
            return structured_error(
                StatusCode::FORBIDDEN,
                "mobile_scope_forbidden",
                "移动端签批凭证仅限访问待办审批，禁止调用桌面管理或配置写入接口",
            );
        }
        return next.run(req).await;
    }

    // 2. Primary loopback listener: check desktop master token first
    if !state.access_token.is_empty() && !provided.is_empty() && constant_time_eq(&provided, &state.access_token) {
        return next.run(req).await;
    }

    // 2b. Capability-path iframe proxy & read-only local preview asset auth (primary loopback listener only):
    //     Allows relative sub-requests inside plugin iframes or sandboxed local file previews
    //     without leaking the master token into query strings or cross-origin headers.
    if !state.remote_listener_only && req.method() == Method::GET {
        if let Some(rest) = path.strip_prefix("/api/fs/preview-asset/") {
            if let Some((cap_id, _)) = rest.split_once('/') {
                let valid = state
                    .preview_assets
                    .lock()
                    .map(|reg| reg.has_cap(cap_id))
                    .unwrap_or(false);
                if valid {
                    return next.run(req).await;
                }
            }
        }
    }
    if !state.remote_listener_only && provided.is_empty() && !state.access_token.is_empty() {
        if let Some(frame_tok) = extract_plugin_frame_path_token(&path) {
            if !frame_tok.starts_with(orlo_core::remote_access::MOBILE_TOKEN_PREFIX)
                && !frame_tok.starts_with(orlo_core::embedded_browser::BROWSER_RW_TOKEN_PREFIX)
                && !frame_tok.starts_with(orlo_core::embedded_browser::BROWSER_RO_TOKEN_PREFIX)
                && !frame_tok.starts_with(orlo_core::desktop_use::DESKTOP_RW_TOKEN_PREFIX)
                && !frame_tok.starts_with(orlo_core::desktop_use::DESKTOP_RO_TOKEN_PREFIX)
                && constant_time_eq(&frame_tok, &state.access_token)
            {
                return next.run(req).await;
            }
        }
    }

    // 2c. Scoped ephemeral browser tokens (`wfb_rw_*` / `wfb_ro_*`) on primary loopback listener.
    //     Checked BEFORE Step 4 empty-token fallback so forged prefixes are always rejected.
    if provided.starts_with(orlo_core::embedded_browser::BROWSER_RW_TOKEN_PREFIX)
        || provided.starts_with(orlo_core::embedded_browser::BROWSER_RO_TOKEN_PREFIX)
    {
        if !state.browser_rw_token.is_empty()
            && constant_time_eq(&provided, &state.browser_rw_token)
        {
            if !path.starts_with("/api/browser/") {
                return structured_error(
                    StatusCode::FORBIDDEN,
                    "browser_scope_forbidden",
                    "浏览器受限凭证仅限访问 /api/browser/* 接口",
                );
            }
            req.extensions_mut().insert(BrowserTokenScope::ReadWrite);
            return next.run(req).await;
        }
        if !state.browser_ro_token.is_empty()
            && constant_time_eq(&provided, &state.browser_ro_token)
        {
            if !orlo_core::embedded_browser::is_browser_readonly_route_allowed(&method, &path) {
                return structured_error(
                    StatusCode::FORBIDDEN,
                    "browser_readonly_forbidden",
                    "只读浏览器凭证禁止执行写操作或访问非浏览器接口",
                );
            }
            req.extensions_mut().insert(BrowserTokenScope::ReadOnly);
            return next.run(req).await;
        }
        return structured_error(
            StatusCode::UNAUTHORIZED,
            "browser_unauthorized",
            "浏览器凭证无效",
        );
    }

    // 2d. Scoped ephemeral desktop tokens (`wfd_rw_*` / `wfd_ro_*`) on primary loopback listener.
    if provided.starts_with(orlo_core::desktop_use::DESKTOP_RW_TOKEN_PREFIX)
        || provided.starts_with(orlo_core::desktop_use::DESKTOP_RO_TOKEN_PREFIX)
    {
        if !state.desktop_rw_token.is_empty()
            && constant_time_eq(&provided, &state.desktop_rw_token)
        {
            if !path.starts_with("/api/desktop/") {
                return structured_error(
                    StatusCode::FORBIDDEN,
                    "desktop_scope_forbidden",
                    "桌面操控受限凭证仅限访问 /api/desktop/* 接口",
                );
            }
            req.extensions_mut().insert(DesktopTokenScope::ReadWrite);
            return next.run(req).await;
        }
        if !state.desktop_ro_token.is_empty()
            && constant_time_eq(&provided, &state.desktop_ro_token)
        {
            if !orlo_core::desktop_use::is_desktop_readonly_route_allowed(&method, &path) {
                return structured_error(
                    StatusCode::FORBIDDEN,
                    "desktop_readonly_forbidden",
                    "只读桌面凭证禁止执行窗口绑定、急停或键鼠操控动作",
                );
            }
            req.extensions_mut().insert(DesktopTokenScope::ReadOnly);
            return next.run(req).await;
        }
        return structured_error(
            StatusCode::UNAUTHORIZED,
            "desktop_unauthorized",
            "桌面操控凭证无效",
        );
    }

    // 3. Explicit mobile scoped token presented on primary listener (e.g. loopback preview / E2E tests)
    if is_mobile_prefix || (!state.access_token.is_empty() && !provided.is_empty()) {
        let cfg = orlo_core::remote_access::load_remote_access_config(&state.data_dir);
        if cfg.enabled
            && !cfg.mobile_token.is_empty()
            && !provided.is_empty()
            && constant_time_eq(&provided, &cfg.mobile_token)
        {
            if !orlo_core::remote_access::is_mobile_scoped_route_allowed(&method, &path) {
                return structured_error(
                    StatusCode::FORBIDDEN,
                    "mobile_scope_forbidden",
                    "移动端签批凭证仅限访问待办审批，禁止调用桌面管理或配置写入接口",
                );
            }
            return next.run(req).await;
        }
        if is_mobile_prefix {
            return structured_error(
                StatusCode::UNAUTHORIZED,
                "mobile_unauthorized",
                "移动端签批凭证无效或已被吊销，请在桌面端重新扫码配对",
            );
        }
    }

    // 4. Loopback dev/test mode with empty desktop access_token and no mobile token
    if state.access_token.is_empty() {
        return next.run(req).await;
    }

    structured_error(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "Unauthorized: invalid or missing access token",
    )
}

pub(crate) fn content_type_for_path(p: &Path) -> &'static str {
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

pub(crate) async fn serve_index(State(state): State<AppState>) -> Response {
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

pub(crate) async fn serve_asset(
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

pub(crate) async fn serve_favicon() -> StatusCode {
    StatusCode::NO_CONTENT
}

pub(crate) fn git_err_resp(err: GitError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    structured_error(status, err.code, err.message)
}

pub(crate) fn mcp_err_resp(err: McpError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    structured_error(status, err.code, err.message)
}

pub(crate) fn tool_pack_err_resp(err: ToolPackError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    structured_error(status, err.code, err.message)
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

pub(crate) fn is_safe_proxy_path(path: &str) -> bool {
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

pub(crate) fn is_safe_plugin_proxy_path(path: &str) -> bool {
    if !path.starts_with('/') {
        return false;
    }
    if path.contains('\\')
        || path.contains("//")
        || path.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return false;
    }
    if path.split('/').any(|seg| seg == "..") {
        return false;
    }
    let decoded = percent_decode_simple(path);
    if decoded.contains('\\') || decoded.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    !decoded.split('/').any(|seg| seg == "..")
}

pub(crate) fn extract_plugin_frame_path_token(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/api/plugins/")?;
    let mut it = rest.splitn(4, '/');
    let tool_id = it.next()?;
    let segment = it.next()?;
    let token = it.next()?;
    if tool_id.is_empty() || segment != "frame" || token.is_empty() {
        return None;
    }
    let decoded = percent_decode_simple(token);
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

pub(crate) fn strip_token_query(query: Option<&str>) -> Option<String> {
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

pub(crate) fn supervisor_err_resp(err: SupervisorError) -> Response {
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

pub(crate) fn acp_provider_err_resp(err: AcpProviderError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_REQUEST);
    structured_error(status, err.code, err.message)
}

pub(crate) fn engine_err_resp(err: EngineError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    structured_error(status, err.code, err.message)
}

pub(crate) fn default_true_bool() -> bool {
    true
}

pub(crate) fn ir_err_resp(err: IrError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_REQUEST);
    structured_error(status, err.code, err.message)
}

pub(crate) fn orch_err_resp(err: OrchestratorError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_REQUEST);
    structured_error(status, err.code, err.message)
}

pub(crate) fn copilot_err_resp(err: CopilotError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_GATEWAY);
    structured_error(status, err.code, err.message)
}

pub(crate) fn auth_err_resp(err: AuthError) -> Response {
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

pub(crate) fn is_hop_by_hop(name: &HeaderName) -> bool {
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

pub(crate) fn should_strip_outbound_header(name: &HeaderName) -> bool {
    if is_hop_by_hop(name) {
        return true;
    }
    let low = name.as_str().to_ascii_lowercase();
    if low.starts_with("sec-fetch-") {
        return true;
    }
    matches!(
        low.as_str(),
        "authorization"
            | "cookie"
            | "origin"
            | "referer"
            | "forwarded"
            | "x-forwarded-for"
            | "x-forwarded-host"
            | "x-forwarded-proto"
    )
}

pub(crate) async fn forward_to_upstream(
    state: &AppState,
    target: &UpstreamTarget,
    method: Method,
    path: &str,
    query: Option<&str>,
    req_headers: &HeaderMap,
    body: Body,
) -> Response {
    forward_to_upstream_inner(state, target, method, path, query, req_headers, body, true, false).await
}

pub(crate) async fn forward_to_plugin_upstream(
    state: &AppState,
    target: &UpstreamTarget,
    method: Method,
    path: &str,
    query: Option<&str>,
    req_headers: &HeaderMap,
    body: Body,
) -> Response {
    forward_to_upstream_inner(state, target, method, path, query, req_headers, body, false, true).await
}

#[allow(clippy::too_many_arguments)]
async fn forward_to_upstream_inner(
    state: &AppState,
    target: &UpstreamTarget,
    method: Method,
    path: &str,
    query: Option<&str>,
    req_headers: &HeaderMap,
    body: Body,
    require_api_prefix: bool,
    strip_frame_guards: bool,
) -> Response {
    if !is_loopback_upstream(&target.base_url) {
        return structured_error(
            StatusCode::FORBIDDEN,
            "forbidden_upstream",
            "Refusing to proxy to non-loopback upstream URL",
        );
    }
    let safe = if require_api_prefix {
        is_safe_proxy_path(path)
    } else {
        is_safe_plugin_proxy_path(path)
    };
    if !safe {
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
            if strip_frame_guards && hn == header::X_FRAME_OPTIONS {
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

pub(crate) async fn fallback_handler(State(state): State<AppState>, req: Request) -> Response {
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
