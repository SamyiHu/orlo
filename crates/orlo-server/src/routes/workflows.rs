//! Workflows, GraphIR CRUD, Runs, Approvals, Artifacts, Locks, Proposals, Harness Evolution, and Skills routes.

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

#[derive(Deserialize, Default)]
pub(crate) struct RunsQuery {
    limit: Option<usize>,
    offset: Option<usize>,
    status: Option<String>,
    workflow_id: Option<String>,
    search: Option<String>,
    summary: Option<bool>,
}

pub(crate) async fn api_list_runs(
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

#[derive(Deserialize)]
pub(crate) struct StartRunBody {
    workflow_id: String,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    background: Option<bool>,
    #[serde(default)]
    trigger_source: Option<String>,
}

pub(crate) async fn api_start_run(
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
pub(crate) struct RunViewQuery {
    view: Option<String>,
}

pub(crate) async fn api_get_run(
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

pub(crate) async fn api_delete_run(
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
pub(crate) struct ApproveRunBody {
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

pub(crate) async fn api_approve_run(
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
pub(crate) struct RetryRunBody {
    #[serde(default)]
    param_patch: Option<serde_json::Map<String, Value>>,
    #[serde(default)]
    diagnosis: String,
    #[serde(default)]
    background: Option<bool>,
}

pub(crate) async fn api_retry_run(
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
pub(crate) struct CancelRunBody {
    #[serde(default)]
    note: String,
}

pub(crate) async fn api_cancel_run(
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
pub(crate) struct RerunFromStepBody {
    #[serde(default)]
    param_patch: Option<serde_json::Map<String, Value>>,
    #[serde(default)]
    note: String,
    #[serde(default)]
    background: Option<bool>,
}

pub(crate) async fn api_rerun_from_step(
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
pub(crate) struct UploadArtifactQuery {
    filename: Option<String>,
    step_id: Option<String>,
}

pub(crate) fn parse_single_byte_range(range_hdr: &str, total: usize) -> Option<(usize, usize)> {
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

pub(crate) async fn api_upload_run_artifact(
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

pub(crate) async fn api_download_artifact(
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

pub(crate) async fn api_list_locks(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || workflows::list_locks(&dir)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize)]
pub(crate) struct AcquireLockRequest {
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

pub(crate) async fn api_acquire_lock(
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
pub(crate) struct RenewLockRequest {
    resource: String,
    #[serde(default)]
    ttl_seconds: Option<i64>,
}

pub(crate) async fn api_renew_lock(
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

pub(crate) async fn api_prune_locks(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || store::prune_expired_locks(&dir)).await {
        Ok(Ok(pruned)) => Json(json!({ "pruned": pruned })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_release_lock(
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
pub(crate) struct ProposalsQuery {
    status: Option<String>,
}

pub(crate) async fn api_list_proposals(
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
pub(crate) struct HarnessTreeQuery {
    workflow_id: Option<String>,
}

pub(crate) async fn api_get_harness_tree(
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

pub(crate) async fn api_evolve_run(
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

pub(crate) async fn api_get_run_harness_ledger(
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

#[derive(Deserialize, Default)]
pub(crate) struct EvolveThreadBody {
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    dry_run: Option<bool>,
}

pub(crate) async fn api_evolve_thread(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    body_opt: Option<Json<EvolveThreadBody>>,
) -> Response {
    let body = body_opt.map(|Json(b)| b).unwrap_or_default();
    match orlo_core::harness_evo::evolve_thread(
        &state.engine,
        &session_id,
        body.provider_id.as_deref(),
        body.dry_run.unwrap_or(false),
    )
    .await
    {
        Ok(val) => {
            if let Some(pid) = val
                .get("proposal")
                .and_then(|p| p.get("proposal_id"))
                .and_then(|v| v.as_str())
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
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "evolve_thread_failed", e),
    }
}

pub(crate) async fn api_list_eval_suites(State(state): State<AppState>) -> Response {
    let suites = orlo_core::eval::list_eval_suites(&state.data_dir);
    Json(json!({ "ok": true, "suites": suites })).into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct RunEvalBody {
    #[serde(default)]
    suite_id: String,
    #[serde(default)]
    provider_id: Option<String>,
}

pub(crate) async fn api_run_eval_suite(
    State(state): State<AppState>,
    body_opt: Option<Json<RunEvalBody>>,
) -> Response {
    let body = body_opt.map(|Json(b)| b).unwrap_or_default();
    let sid = if body.suite_id.trim().is_empty() {
        "builtin_ade_smoke"
    } else {
        body.suite_id.trim()
    };
    match orlo_core::eval::run_eval_suite(&state.data_dir, sid, body.provider_id.as_deref()).await {
        Ok(rep) => Json(json!({ "ok": true, "report": rep })).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "eval_failed", e),
    }
}

pub(crate) async fn api_list_eval_reports(State(state): State<AppState>) -> Response {
    let reports = orlo_core::eval::list_eval_reports(&state.data_dir, 20);
    Json(json!({ "ok": true, "reports": reports })).into_response()
}

#[derive(Deserialize)]
pub(crate) struct ProposalReviewBody {
    accept: bool,
    #[serde(default)]
    note: String,
}

pub(crate) async fn api_review_proposal(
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

pub(crate) async fn api_list_workflows(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::list_workflows_metadata(&dir)).await {
        Ok(list) => Json(Value::Array(list)).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_reload_workflows(State(state): State<AppState>) -> Response {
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

pub(crate) async fn api_create_workflow(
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

pub(crate) async fn api_list_graphs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::list_graphs_json(&dir)).await {
        Ok(val) => Json(Value::Array(val)).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_get_graph(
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

pub(crate) async fn api_validate_graph(State(state): State<AppState>, Json(payload): Json<Value>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || ir::validate_graph_payload(&dir, &payload)).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_create_graph(State(state): State<AppState>, Json(payload): Json<Value>) -> Response {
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

pub(crate) async fn api_save_graph(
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

pub(crate) async fn api_delete_graph(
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

pub(crate) async fn api_list_skills(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || skills::discover_skills(&dir)).await {
        Ok(items) => Json(json!({ "skills": items })).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_get_skill_detail(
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

pub(crate) fn default_import_provider() -> String {
    "agy-acp".to_string()
}

#[derive(Deserialize)]
pub(crate) struct ImportSkillBody {
    skill_name: String,
    #[serde(default)]
    workflow_id: Option<String>,
    #[serde(default = "default_import_provider")]
    provider_id: String,
    #[serde(default)]
    use_ai: bool,
}

pub(crate) async fn api_import_skill(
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
