//! System health, overview, settings, privacy audit, plugins/MCP, memory, auth, themes, and global SSE routes.

#[allow(unused_imports)]
use crate::state::*;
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
use crate::routes::programs::build_inbox_items;

pub(crate) async fn api_health() -> Json<Value> {
    Json(json!({ "status": "ok", "engine": "rust-native" }))
}

#[derive(Deserialize, Default)]
pub(crate) struct OverviewQuery {
    probe: Option<bool>,
}

pub(crate) async fn api_overview(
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
    let test_mode = auth::is_test_mode(&state.data_dir);
    if let Some(obj) = val.as_object_mut() {
        obj.insert("inbox_count".to_string(), json!(inbox_count));
        obj.insert("test_mode".to_string(), json!(test_mode));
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

pub(crate) async fn api_download_logs(State(state): State<AppState>) -> Response {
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
                    "attachment; filename=\"workflow-ade.log\"",
                ),
            ],
            data,
        )
            .into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "log_error", e.to_string()),
    }
}

pub(crate) async fn api_diagnostics_env(State(state): State<AppState>) -> Response {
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
pub(crate) struct SettingsQuery {
    refresh: Option<bool>,
}

pub(crate) async fn api_get_settings(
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

pub(crate) async fn api_update_settings(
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
pub(crate) struct OpenDirBody {
    target: Option<String>,
}

pub(crate) async fn api_open_local_dir(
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
pub(crate) struct PrivacyAuditQuery {
    limit: Option<usize>,
}

pub(crate) async fn api_get_privacy_audit(
    State(state): State<AppState>,
    Query(q): Query<PrivacyAuditQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let lim = q.limit.unwrap_or(100);
    match tokio::task::spawn_blocking(move || orlo_core::privacy::list_privacy_audit(&dir, lim))
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            e.to_string(),
        ),
    }
}

pub(crate) async fn api_clear_privacy_audit(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || orlo_core::privacy::clear_privacy_audit(&dir)).await {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "clear_error", e),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            e.to_string(),
        ),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct PrivacyTestBody {
    text: String,
}

pub(crate) async fn api_test_privacy_sample(
    State(state): State<AppState>,
    Json(body): Json<PrivacyTestBody>,
) -> Response {
    let dir = state.data_dir.clone();
    let text = body.text;
    match tokio::task::spawn_blocking(move || orlo_core::privacy::test_privacy_sample(&dir, &text))
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            e.to_string(),
        ),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct NotifHistoryQuery {
    limit: Option<usize>,
}

pub(crate) async fn api_notifications_history(
    State(state): State<AppState>,
    Query(q): Query<NotifHistoryQuery>,
) -> Response {
    let channels = state.notifier.load_channels();
    let history = state.notifier.list_history(q.limit.unwrap_or(30));
    Json(json!({ "channels": channels, "history": history })).into_response()
}

pub(crate) async fn api_notifications_test(State(state): State<AppState>) -> Response {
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
pub(crate) struct InternalNotifyBody {
    event_type: Option<String>,
    #[serde(default)]
    payload: Value,
}

pub(crate) async fn api_internal_notify(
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
pub(crate) struct PluginsQuery {
    probe: Option<bool>,
}

pub(crate) async fn api_list_plugins(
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

pub(crate) async fn api_upsert_plugin(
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

pub(crate) async fn api_import_plugins(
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

pub(crate) async fn api_patch_plugin(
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

pub(crate) async fn api_delete_plugin(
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

pub(crate) async fn api_start_serialkit(State(state): State<AppState>) -> Response {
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

pub(crate) async fn proxy_plugin_request(state: &AppState, tool_id: String, subpath: String, req: Request) -> Response {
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

pub(crate) async fn api_plugin_proxy_root(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    req: Request,
) -> Response {
    proxy_plugin_request(&state, tool_id, String::new(), req).await
}

pub(crate) async fn api_plugin_proxy(
    State(state): State<AppState>,
    AxumPath((tool_id, subpath)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    proxy_plugin_request(&state, tool_id, subpath, req).await
}

pub(crate) async fn api_plugin_bridge(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    match state.plugin_bridges.invoke(&state.data_dir, &tool_id, body).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => mcp_err_resp(e),
    }
}

pub(crate) async fn api_plugin_client_js(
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
pub(crate) struct DshConfigQuery {
    refresh: Option<String>,
    workspace: Option<String>,
}

pub(crate) async fn api_plugin_dsh_config(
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

pub(crate) async fn api_plugin_dsh_agent_get(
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

pub(crate) async fn api_plugin_dsh_agent_post(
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

pub(crate) async fn api_plugin_dsh_op(
    State(state): State<AppState>,
    AxumPath(tool_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    match state.plugin_bridges.invoke(&state.data_dir, &tool_id, body).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => mcp_err_resp(e),
    }
}

pub(crate) async fn api_plugin_dsh_fallback(
    State(state): State<AppState>,
    AxumPath((tool_id, subpath)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    proxy_plugin_request(&state, tool_id, subpath, req).await
}

pub(crate) async fn api_list_mcp_servers(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || mcp::load_mcp_servers(&dir)).await {
        Ok(servers) => Json(json!({ "servers": servers })).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize)]
pub(crate) struct McpImportBody {
    json: String,
}

pub(crate) async fn api_import_mcp_servers(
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

pub(crate) async fn api_upsert_mcp_server(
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

pub(crate) async fn api_patch_mcp_server(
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

pub(crate) async fn api_delete_mcp_server(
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

pub(crate) async fn api_list_tool_packs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || tool_packs::list_packs(&dir)).await {
        Ok(packs) => Json(json!({ "packs": packs })).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_create_tool_pack(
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

pub(crate) async fn api_patch_tool_pack(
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

pub(crate) async fn api_delete_tool_pack(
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

pub(crate) async fn api_resolve_tool_packs(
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
pub(crate) struct UsageQuotasQuery {
    refresh: Option<bool>,
}

pub(crate) async fn api_get_usage_quotas(
    State(state): State<AppState>,
    Query(q): Query<UsageQuotasQuery>,
) -> Response {
    let val = state
        .usage_registry
        .collect_all_quotas(q.refresh.unwrap_or(false))
        .await;
    Json(val).into_response()
}

pub(crate) async fn api_list_usage_providers(State(state): State<AppState>) -> Response {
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

pub(crate) async fn api_upsert_usage_provider(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Response {
    match state.usage_registry.upsert_provider(&payload).await {
        Ok(saved) => Json(json!({ "ok": true, "provider": saved })).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

pub(crate) async fn api_delete_usage_provider(
    State(state): State<AppState>,
    AxumPath(provider_id): AxumPath<String>,
) -> Response {
    if state.usage_registry.delete_provider(&provider_id).await {
        Json(json!({ "ok": true, "deleted": provider_id })).into_response()
    } else {
        structured_error(StatusCode::NOT_FOUND, "not_found", "provider not found")
    }
}

pub(crate) async fn api_test_usage_provider(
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

pub(crate) async fn api_push_usage_quotas(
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

#[derive(Deserialize, Default)]
pub(crate) struct MemoriesQuery {
    scope: Option<String>,
    project_id: Option<String>,
    kind: Option<String>,
    include_invalidated: Option<bool>,
    limit: Option<usize>,
}

pub(crate) async fn api_list_memories(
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

pub(crate) async fn api_memory_stats(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || memory::memory_stats(&dir)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_search_memories(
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

pub(crate) async fn api_create_memory(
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

pub(crate) async fn api_update_memory(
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

pub(crate) async fn api_invalidate_memory(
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

pub(crate) async fn api_restore_memory(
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

pub(crate) async fn api_delete_memory(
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

pub(crate) async fn api_extract_memory(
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

pub(crate) async fn api_diagnostics_perf(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    let started_at = state.started_at_unix;
    let uptime_sec = state.started_instant.elapsed().as_secs_f64();
    let live_sessions = state.supervisor.active_session_count();
    let active_acp = state.acp_manager.active_count() + live_sessions;
    let sse_subs = state.events_tx.receiver_count();
    let lifecycle = services::ResourceLifecycleStats {
        live_sessions,
        pooled_connections: state.supervisor.pooled_connection_count(),
        copilot_sessions: state.copilot.active_session_count(),
        warm_workers: state.orchestrator.warm_worker_count_sync(),
        plugin_bridges: state.plugin_bridges.active_worker_count(),
        swarm_runs: state.swarm.active_run_count(),
    };
    match tokio::task::spawn_blocking(move || {
        let bots_count = workflows::count_bots(&dir);
        services::collect_perf_diagnostics_payload(
            &dir,
            started_at,
            uptime_sec,
            active_acp,
            sse_subs,
            bots_count,
            lifecycle,
        )
    })
    .await
    {
        Ok(payload) => Json(payload).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_diagnostics_trim(State(state): State<AppState>) -> Response {
    // Immediate gentle sweep of expired idle resources + Win32 working-set trim
    let warm_reaped = state
        .orchestrator
        .reap_idle_warm_workers(Duration::from_secs(60))
        .await;
    let sup_reaped = state
        .supervisor
        .reap_idle_resources(Duration::from_secs(300), Duration::from_secs(120))
        .await;
    let copilot_reaped = state
        .copilot
        .reap_idle_sessions(Duration::from_secs(300))
        .await;
    let bridges_reaped = state
        .plugin_bridges
        .reap_idle_workers(Duration::from_secs(180))
        .await;
    let swarm_pruned = state.swarm.prune_stale_runs(16);

    let trim = tokio::task::spawn_blocking(|| services::trim_all_processes(None))
        .await
        .unwrap_or(services::MemoryTrimReport {
            host_before_mb: 0.0,
            host_after_mb: 0.0,
            sidecar_before_mb: None,
            sidecar_after_mb: None,
            trimmed: false,
        });

    Json(json!({
        "ok": true,
        "host_before_mb": trim.host_before_mb,
        "host_after_mb": trim.host_after_mb,
        "trimmed": trim.trimmed,
        "reaped": {
            "warm_workers": warm_reaped,
            "sessions": sup_reaped.sessions_reaped,
            "pools": sup_reaped.pools_reaped,
            "copilot_sessions": copilot_reaped,
            "plugin_bridges": bridges_reaped,
            "swarm_runs": swarm_pruned,
        }
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct CleanupQuery {
    days: Option<u64>,
}

pub(crate) async fn api_diagnostics_cleanup(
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
pub(crate) struct FsBrowseQuery {
    path: Option<String>,
    mode: Option<String>,
    accept: Option<String>,
}

pub(crate) async fn api_fs_browse(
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
pub(crate) struct FsPickBody {
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    initial_path: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    accept: Option<Vec<String>>,
    #[serde(default)]
    dry_run: Option<bool>,
}

static NATIVE_PICK_IN_FLIGHT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

struct NativePickGuard;
impl Drop for NativePickGuard {
    fn drop(&mut self) {
        NATIVE_PICK_IN_FLIGHT.store(false, std::sync::atomic::Ordering::Release);
    }
}

fn resolve_initial_picker_dir(raw: Option<&str>) -> Option<PathBuf> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let p = PathBuf::from(trimmed);
    if p.is_dir() {
        Some(p)
    } else if p.is_file() {
        p.parent().filter(|parent| parent.is_dir()).map(Path::to_path_buf)
    } else {
        p.parent().filter(|parent| parent.is_dir()).map(Path::to_path_buf)
    }
}

pub(crate) async fn api_fs_pick(
    State(state): State<AppState>,
    Json(body): Json<FsPickBody>,
) -> Response {
    let _ = &state;
    let mode = body
        .mode
        .as_deref()
        .unwrap_or("dir")
        .trim()
        .to_ascii_lowercase();
    if mode != "dir" && mode != "file" {
        return Json(json!({
            "supported": false,
            "cancelled": false,
            "path": Value::Null,
            "reason": "unsupported_mode",
        }))
        .into_response();
    }

    let env_disabled = std::env::var("WF_DISABLE_NATIVE_DIALOG")
        .ok()
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    if body.dry_run == Some(true) || env_disabled {
        return Json(json!({
            "supported": false,
            "cancelled": false,
            "path": Value::Null,
            "reason": "dry_run",
        }))
        .into_response();
    }

    if NATIVE_PICK_IN_FLIGHT
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        )
        .is_err()
    {
        return Json(json!({
            "supported": true,
            "busy": true,
            "cancelled": true,
            "path": Value::Null,
        }))
        .into_response();
    }

    let initial_dir = resolve_initial_picker_dir(body.initial_path.as_deref());
    let title = body
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let accept: Vec<String> = body
        .accept
        .unwrap_or_default()
        .into_iter()
        .map(|ext| ext.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    // Dedicated OS thread guarantees a clean STA COM apartment on Windows and never ties up Tokio's pool.
    let spawn_res = std::thread::Builder::new()
        .name("ade-native-fs-pick".to_string())
        .spawn(move || {
            let _guard = NativePickGuard;
            let mut dialog = rfd::FileDialog::new();
            if let Some(t) = title {
                dialog = dialog.set_title(t);
            }
            if let Some(dir) = initial_dir {
                dialog = dialog.set_directory(dir);
            }
            if mode == "file" && !accept.is_empty() {
                let ext_refs: Vec<&str> = accept.iter().map(String::as_str).collect();
                let filter_label = format!("匹配文件 ({})", ext_refs.iter().map(|e| format!("*.{}", e)).collect::<Vec<_>>().join(", "));
                dialog = dialog.add_filter(filter_label, &ext_refs);
            }
            let picked = if mode == "file" {
                dialog.pick_file()
            } else {
                dialog.pick_folder()
            };
            let normalized = picked.map(|p| orlo_core::paths::norm_slash(&p));
            let _ = tx.send(normalized);
        });

    if let Err(e) = spawn_res {
        NATIVE_PICK_IN_FLIGHT.store(false, std::sync::atomic::Ordering::Release);
        return Json(json!({
            "supported": false,
            "cancelled": false,
            "path": Value::Null,
            "reason": format!("thread_spawn_failed: {}", e),
        }))
        .into_response();
    }

    match rx.await {
        Ok(Some(path)) => Json(json!({
            "supported": true,
            "cancelled": false,
            "path": path,
        }))
        .into_response(),
        Ok(None) => Json(json!({
            "supported": true,
            "cancelled": true,
            "path": Value::Null,
        }))
        .into_response(),
        Err(_) => Json(json!({
            "supported": false,
            "cancelled": false,
            "path": Value::Null,
            "reason": "dialog_channel_closed",
        }))
        .into_response(),
    }
}

#[derive(Deserialize)]
pub(crate) struct FsRevealBody {
    path: String,
}

pub(crate) async fn api_fs_reveal(
    State(state): State<AppState>,
    Json(body): Json<FsRevealBody>,
) -> Response {
    let dry_run = auth::is_test_mode(&state.data_dir);
    let data_dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        services::reveal_local_path_in(Some(&data_dir), &body.path, dry_run)
    })
    .await
    {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::BAD_REQUEST, "fs_reveal_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_reveal_artifact(
    State(state): State<AppState>,
    AxumPath((run_id, artifact_id)): AxumPath<(String, String)>,
) -> Response {
    let (file_path, _art) = match state.engine.resolve_artifact_file(&run_id, &artifact_id) {
        Ok(pair) => pair,
        Err(e) => return engine_err_resp(e),
    };
    let dry_run = auth::is_test_mode(&state.data_dir);
    let data_dir = state.data_dir.clone();
    let target = file_path.to_string_lossy().to_string();
    match tokio::task::spawn_blocking(move || {
        services::reveal_local_path_in(Some(&data_dir), &target, dry_run)
    })
    .await
    {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::BAD_REQUEST, "fs_reveal_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_reveal_run_dir(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
) -> Response {
    let data_dir = state.data_dir.clone();
    let dry_run = auth::is_test_mode(&data_dir);
    let run_opt = store::get_run(&data_dir, &run_id).ok().flatten();
    // Prefer the folder containing the run's first deliverable artifact if it exists;
    // otherwise open runs/<run_id> (or runs/ fallback).
    let mut target_dir = data_dir.join("runs").join(&run_id);
    if let Some(run) = run_opt {
        for art in &run.artifacts {
            if let Ok((fp, _)) = state.engine.resolve_artifact_file(&run_id, &art.artifact_id) {
                if let Some(parent) = fp.parent().filter(|p| p.is_dir()) {
                    target_dir = parent.to_path_buf();
                    break;
                }
            }
        }
    }
    if !target_dir.is_dir() {
        target_dir = data_dir.join("runs");
    }
    let target = target_dir.to_string_lossy().to_string();
    match tokio::task::spawn_blocking(move || {
        services::reveal_local_path_in(Some(&data_dir), &target, dry_run)
    })
    .await
    {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::BAD_REQUEST, "fs_reveal_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct LogsQuery {
    level: Option<String>,
    source: Option<String>,
    search: Option<String>,
    limit: Option<usize>,
}

pub(crate) async fn api_get_logs(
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

pub(crate) async fn api_clear_logs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || workflows::clear_logs(&dir)).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_auth_providers(
    State(state): State<AppState>,
    Query(_q): Query<HashMap<String, String>>,
) -> Response {
    let val = auth::list_auth_providers(&state.data_dir).await;
    Json(val).into_response()
}

pub(crate) async fn api_auth_check(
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

pub(crate) async fn api_auth_login(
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

pub(crate) async fn api_extract_memory_agent(
    State(state): State<AppState>,
    Json(req): Json<AgentExtractRequest>,
) -> Response {
    match memory::extract_with_agent(&state.data_dir, &state.supervisor, req).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "memory_extract_failed", e),
    }
}

pub(crate) async fn api_silent_extract_status(State(state): State<AppState>) -> Response {
    let config = settings::load_memory_extraction_config(&state.data_dir);
    let status = memory::load_silent_extract_status(&state.data_dir);
    Json(json!({
        "config": config,
        "status": status,
    }))
    .into_response()
}

pub(crate) async fn api_silent_extract_update_config(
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

pub(crate) async fn api_silent_extract_tick(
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

pub(crate) async fn api_list_themes(State(state): State<AppState>) -> Response {
    Json(themes::list_themes_json(&state.data_dir)).into_response()
}

pub(crate) async fn api_get_active_theme(State(state): State<AppState>) -> Response {
    let active = themes::get_active_theme(&state.data_dir);
    Json(json!({ "active": active })).into_response()
}

pub(crate) async fn api_apply_theme(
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

pub(crate) async fn api_save_theme(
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

pub(crate) async fn api_delete_theme(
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

pub(crate) async fn api_reset_theme(State(state): State<AppState>) -> Response {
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

pub(crate) async fn api_generate_theme(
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
严格要求：仅输出一个 ```orlo_theme_spec JSON 代码块，字段包含：\n\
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
            "Agent did not return a valid ```orlo_theme_spec JSON block",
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

pub(crate) async fn api_list_theme_wallpapers(State(state): State<AppState>) -> Response {
    let items = themes::list_wallpapers(&state.data_dir);
    Json(json!({ "wallpapers": items })).into_response()
}

pub(crate) async fn api_upload_theme_wallpaper(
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

pub(crate) async fn api_get_theme_wallpaper(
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

pub(crate) async fn api_delete_theme_wallpaper(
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

pub(crate) async fn api_events(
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
