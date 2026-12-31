//! ACP supervisor threads, providers, attachments, Copilot, Orchestrator, and Run Tracker routes.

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

pub(crate) async fn maybe_proxy_run_session(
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
pub(crate) struct ThreadsQuery {
    scope_kind: Option<String>,
    project_id: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize, Default)]
pub(crate) struct SearchMessagesQuery {
    q: String,
    project_id: Option<String>,
    scope_kind: Option<String>,
    limit: Option<usize>,
}

pub(crate) async fn api_search_thread_messages(
    State(state): State<AppState>,
    Query(q): Query<SearchMessagesQuery>,
) -> Response {
    let query_echo = q.q.trim().to_string();
    let dir = state.data_dir.clone();
    let project_id = q.project_id.clone();
    let scope_kind = q.scope_kind.clone();
    let limit = q.limit.unwrap_or(20);
    let q_clone = query_echo.clone();
    match tokio::task::spawn_blocking(move || {
        orlo_core::store::search_supervisor_messages(
            &dir,
            &q_clone,
            project_id.as_deref(),
            scope_kind.as_deref(),
            limit,
        )
    })
    .await
    {
        Ok(Ok(hits)) => Json(json!({ "query": query_echo, "hits": hits })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_list_threads(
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
pub(crate) struct CreateThreadBody {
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
    #[serde(default)]
    auto_title: Option<bool>,
    #[serde(default)]
    tool_packs: Vec<String>,
    #[serde(default)]
    allowed_tools: Vec<String>,
    #[serde(default)]
    config_overrides: HashMap<String, String>,
}

pub(crate) async fn api_create_thread(State(state): State<AppState>, req: Request) -> Response {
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
            auto_title: parsed.auto_title,
            tool_packs: parsed.tool_packs,
            allowed_tools: parsed.allowed_tools,
            config_overrides: parsed.config_overrides,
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
pub(crate) struct RenameThreadBody {
    title: String,
}

pub(crate) async fn api_rename_thread(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<RenameThreadBody>,
) -> Response {
    match state.supervisor.rename_session(&session_id, &body.title).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_generate_thread_title(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    match state.supervisor.generate_session_title(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_delete_thread(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    match state.supervisor.delete_session(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_list_providers(State(state): State<AppState>) -> Response {
    Json(state.supervisor.list_providers()).into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct ProviderConfigOptionsQuery {
    #[serde(default)]
    probe: Option<bool>,
    #[serde(default)]
    refresh: Option<bool>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

pub(crate) async fn api_get_provider_config_options(
    State(state): State<AppState>,
    AxumPath(provider_id): AxumPath<String>,
    Query(q): Query<ProviderConfigOptionsQuery>,
) -> Response {
    let val = state
        .supervisor
        .get_provider_config_options_for_model(
            &provider_id,
            q.probe.unwrap_or(true),
            q.refresh.unwrap_or(false),
            q.cwd.as_deref(),
            q.model.as_deref(),
        )
        .await;
    Json(val).into_response()
}

pub(crate) async fn api_upsert_provider(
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

pub(crate) async fn api_patch_provider(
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

pub(crate) async fn api_delete_provider(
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

pub(crate) async fn api_test_provider(
    State(state): State<AppState>,
    AxumPath(provider_id): AxumPath<String>,
) -> Response {
    Json(state.supervisor.test_provider(&provider_id).await).into_response()
}

pub(crate) async fn api_get_supervisor_session(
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
pub(crate) struct SwitchProviderReq {
    provider_id: String,
}

pub(crate) async fn api_switch_supervisor_provider(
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
pub(crate) struct SwitchWorktreeReq {
    #[serde(default)]
    worktree_path: Option<String>,
    #[serde(default)]
    create_worktree_task: Option<String>,
}

pub(crate) async fn api_switch_supervisor_worktree(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<SwitchWorktreeReq>,
) -> Response {
    match state
        .supervisor
        .switch_worktree(
            &session_id,
            body.worktree_path,
            body.create_worktree_task,
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct EarlierEventsQuery {
    before_seq: Option<i64>,
    limit: Option<usize>,
}

pub(crate) async fn api_list_supervisor_session_events(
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

pub(crate) async fn api_resume_supervisor_session(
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

pub(crate) async fn api_upload_chat_attachment(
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

#[derive(Deserialize)]
pub(crate) struct AttachFromPathBody {
    path: String,
}

pub(crate) async fn api_attach_chat_image_from_path(
    State(state): State<AppState>,
    Json(body): Json<AttachFromPathBody>,
) -> Response {
    if state.remote_listener_only {
        return structured_error(
            StatusCode::FORBIDDEN,
            "forbidden_remote",
            "远程移动端不允许按本机路径导入附件",
        );
    }
    let sup = Arc::clone(&state.supervisor);
    let raw_path = body.path;
    match tokio::task::spawn_blocking(move || sup.save_chat_attachment_from_path(&raw_path)).await {
        Ok(Ok(att)) => Json(att).into_response(),
        Ok(Err(e)) => supervisor_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn stream_body_to_dropped_file(
    sup: Arc<SupervisorManager>,
    raw_filename: String,
    content_length: Option<u64>,
    max_bytes: u64,
    body: Body,
) -> Result<Value, (StatusCode, &'static str, String)> {
    use tokio::io::AsyncWriteExt;

    let format_limit = |limit: u64| -> String {
        if limit >= 1024 * 1024 * 1024 && limit % (1024 * 1024 * 1024) == 0 {
            format!("{} GB", limit / (1024 * 1024 * 1024))
        } else {
            format!("{} MB", (limit / (1024 * 1024)).max(1))
        }
    };

    if let Some(len) = content_length {
        if len == 0 {
            return Err((
                StatusCode::BAD_REQUEST,
                "empty_upload",
                "上传文件不能为空".to_string(),
            ));
        }
        if len > max_bytes {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                format!("单个上传文件不能超过 {} 上限", format_limit(max_bytes)),
            ));
        }
    }

    let sup_prep = Arc::clone(&sup);
    let fname_prep = raw_filename.clone();
    let (short_id, sanitized_name, dest) = tokio::task::spawn_blocking(move || {
        sup_prep.prepare_dropped_file_target(&fname_prep)
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()))?
    .map_err(|e| {
        let st = StatusCode::from_u16(e.status_code).unwrap_or(StatusCode::BAD_REQUEST);
        (st, "upload_prepare_failed", e.message)
    })?;

    let mut file = tokio::fs::File::create(&dest).await.map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "io_error",
            format!("创建上传文件失败：{}", e),
        )
    })?;

    let mut total: u64 = 0;
    let mut stream = body.into_data_stream();
    let stream_res: Result<(), (StatusCode, &'static str, String)> = async {
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    "upload_stream_error",
                    format!("读取上传数据流失败：{}", e),
                )
            })?;
            if chunk.is_empty() {
                continue;
            }
            total = total.saturating_add(chunk.len() as u64);
            if total > max_bytes {
                return Err((
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "payload_too_large",
                    format!("单个上传文件不能超过 {} 上限", format_limit(max_bytes)),
                ));
            }
            file.write_all(&chunk).await.map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "io_error",
                    format!("写入上传文件失败：{}", e),
                )
            })?;
        }
        if total == 0 {
            return Err((
                StatusCode::BAD_REQUEST,
                "empty_upload",
                "上传文件不能为空".to_string(),
            ));
        }
        file.flush().await.map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "io_error",
                format!("落盘上传文件失败：{}", e),
            )
        })?;
        Ok(())
    }
    .await;

    drop(file);
    if let Err(err) = stream_res {
        let _ = tokio::fs::remove_file(&dest).await;
        return Err(err);
    }

    let canon = std::fs::canonicalize(&dest).unwrap_or(dest);
    Ok(json!({
        "id": short_id,
        "name": sanitized_name,
        "path": orlo_core::paths::norm_slash(&canon),
        "size_bytes": total,
    }))
}

pub(crate) async fn api_upload_dropped_file(
    State(state): State<AppState>,
    Query(q): Query<UploadAttachmentQuery>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let fname = q
        .filename
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("dropped_file.bin")
        .to_string();
    let content_length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let max_bytes = if state.remote_listener_only {
        SupervisorManager::REMOTE_MAX_DROPPED_FILE_BYTES
    } else {
        SupervisorManager::max_dropped_file_bytes()
    };
    match stream_body_to_dropped_file(
        Arc::clone(&state.supervisor),
        fname,
        content_length,
        max_bytes,
        body,
    )
    .await
    {
        Ok(res) => Json(res).into_response(),
        Err((status, code, msg)) => structured_error(status, code, msg),
    }
}

pub(crate) async fn api_get_chat_attachment(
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
pub(crate) struct SupervisorPromptBody {
    #[serde(default)]
    text: String,
    step_id: Option<String>,
    refresh_snapshot: Option<bool>,
    #[serde(default)]
    attachments: Vec<orlo_core::supervisor::PromptAttachment>,
    #[serde(default)]
    queue_mode: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct CompactSessionBody {
    #[serde(default)]
    keep_recent_turns: Option<usize>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    mode: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct ForkSessionBody {
    #[serde(default)]
    up_to_seq: Option<i64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    provider_id: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct SideQuestionBody {
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    selection_text: Option<String>,
    #[serde(default)]
    source_message_excerpt: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct DigestQuery {
    #[serde(default)]
    max_chars: Option<usize>,
}

pub(crate) async fn api_get_supervisor_session_digest(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Query(q): Query<DigestQuery>,
) -> Response {
    match state
        .supervisor
        .build_thread_bridge_digest(&session_id, q.max_chars.unwrap_or(3200))
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_fork_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let raw = to_bytes(req.into_body(), 256 * 1024).await.unwrap_or_default();
    let body: ForkSessionBody = if raw.is_empty() {
        ForkSessionBody::default()
    } else {
        serde_json::from_slice(&raw).unwrap_or_default()
    };
    match state
        .supervisor
        .fork_session(
            &session_id,
            body.up_to_seq,
            body.title.as_deref(),
            body.provider_id.as_deref(),
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_create_side_question_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let raw = to_bytes(req.into_body(), 256 * 1024).await.unwrap_or_default();
    let body: SideQuestionBody = if raw.is_empty() {
        SideQuestionBody::default()
    } else {
        serde_json::from_slice(&raw).unwrap_or_default()
    };
    match state
        .supervisor
        .create_side_question_session(
            Some(&session_id),
            body.provider_id.as_deref(),
            body.selection_text.as_deref(),
            body.source_message_excerpt.as_deref(),
            body.model.as_deref(),
            body.project_id.as_deref(),
            body.cwd.as_deref(),
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_create_standalone_side_question(
    State(state): State<AppState>,
    req: Request,
) -> Response {
    let raw = to_bytes(req.into_body(), 256 * 1024).await.unwrap_or_default();
    let body: SideQuestionBody = if raw.is_empty() {
        SideQuestionBody::default()
    } else {
        serde_json::from_slice(&raw).unwrap_or_default()
    };
    match state
        .supervisor
        .create_side_question_session(
            None,
            body.provider_id.as_deref(),
            body.selection_text.as_deref(),
            body.source_message_excerpt.as_deref(),
            body.model.as_deref(),
            body.project_id.as_deref(),
            body.cwd.as_deref(),
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_compact_supervisor_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    req: Request,
) -> Response {
    let raw = to_bytes(req.into_body(), 256 * 1024).await.unwrap_or_default();
    let body: CompactSessionBody = if raw.is_empty() {
        CompactSessionBody::default()
    } else {
        serde_json::from_slice(&raw).unwrap_or_default()
    };
    match state
        .supervisor
        .compact_session_with_mode(
            &session_id,
            body.keep_recent_turns,
            body.note.as_deref(),
            body.mode.as_deref(),
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_prompt_supervisor_session(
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
        .send_prompt_with_mode(
            &session_id,
            &body.text,
            body.step_id.as_deref(),
            body.refresh_snapshot.unwrap_or(false),
            &body.attachments,
            body.queue_mode.as_deref(),
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_steer_queued_prompt(
    State(state): State<AppState>,
    AxumPath((session_id, queue_id)): AxumPath<(String, String)>,
) -> Response {
    match state
        .supervisor
        .steer_queued_prompt(&session_id, &queue_id)
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_remove_queued_prompt(
    State(state): State<AppState>,
    AxumPath((session_id, queue_id)): AxumPath<(String, String)>,
) -> Response {
    match state
        .supervisor
        .remove_queued_prompt(&session_id, &queue_id)
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

pub(crate) async fn api_cancel_supervisor_session(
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
pub(crate) struct PermissionBody {
    option_id: Option<String>,
    cancelled: Option<bool>,
}

pub(crate) async fn api_resolve_supervisor_permission(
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
pub(crate) struct ConfigBody {
    config_id: String,
    value: String,
}

pub(crate) async fn api_set_supervisor_config(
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
pub(crate) struct PolicyBody {
    permission_policy: String,
}

pub(crate) async fn api_set_supervisor_policy(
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

pub(crate) async fn api_rewind_supervisor_session(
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

pub(crate) async fn api_close_supervisor_session(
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

pub(crate) async fn api_stream_supervisor_session(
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

pub(crate) async fn api_list_run_supervisor_sessions(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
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
    let parent_session = state
        .supervisor
        .get_parent_session_summary(&run.trigger_source)
        .await;
    match state.supervisor.list_sessions_for_run(&run_id).await {
        Ok(sessions) => Json(json!({
            "sessions": sessions,
            "parent_session": parent_session,
            "trigger_source": run.trigger_source,
        }))
        .into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct CreateRunSupervisorBody {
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

pub(crate) async fn api_create_run_supervisor_session(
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
pub(crate) struct ApplyPatchBody {
    #[serde(default)]
    param_patch: serde_json::Map<String, Value>,
    #[serde(default)]
    diagnosis: String,
}

pub(crate) async fn api_apply_supervisor_patch(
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
pub(crate) struct RunTrackerSessionBody {
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    permission_policy: Option<String>,
    #[serde(default)]
    auto_track: Option<bool>,
    #[serde(default)]
    force_dedicated: bool,
}

pub(crate) async fn api_run_tracker_session(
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
        .ensure_run_tracker_session_with_options(
            &run_id,
            &run.workflow_id,
            body.provider_id.as_deref(),
            body.permission_policy.as_deref().unwrap_or("auto_wf_read"),
            Some(&ai_view),
            body.force_dedicated,
        )
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => supervisor_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct RunAutoTrackBody {
    enabled: bool,
    #[serde(default)]
    provider_id: Option<String>,
}

pub(crate) async fn api_run_tracker_auto_track(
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
pub(crate) struct RunTrackerReviewBody {
    #[serde(default)]
    provider_id: Option<String>,
}

pub(crate) async fn api_run_tracker_review(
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

#[derive(Deserialize, Default)]
pub(crate) struct CreateCopilotSessionBody {
    provider_id: Option<String>,
}

pub(crate) async fn api_create_copilot_session(
    State(state): State<AppState>,
    body: Option<Json<CreateCopilotSessionBody>>,
) -> Response {
    let pid = body.and_then(|b| b.0.provider_id);
    match state.copilot.create_session(pid.as_deref()).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => copilot_err_resp(e),
    }
}

pub(crate) async fn api_get_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    match state.copilot.get_session_state(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => copilot_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct CopilotChatBody {
    message: String,
    #[serde(default)]
    graph: Option<Value>,
    #[serde(default)]
    validation_issues: Option<Vec<Value>>,
    #[serde(default)]
    wait: bool,
}

pub(crate) async fn api_chat_copilot_session(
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

pub(crate) async fn api_cancel_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    match state.copilot.cancel_turn(&session_id).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => copilot_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct CopilotConfigBody {
    config_id: String,
    value: String,
}

pub(crate) async fn api_config_copilot_session(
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

pub(crate) async fn api_close_copilot_session(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    let val = state.copilot.close_session(&session_id).await;
    Json(val).into_response()
}

pub(crate) async fn api_stream_copilot_session(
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

#[derive(Deserialize, Default)]
pub(crate) struct OrchCatalogQuery {
    session_id: Option<String>,
}

pub(crate) async fn api_orchestrator_catalog(
    State(state): State<AppState>,
    Query(q): Query<OrchCatalogQuery>,
) -> Response {
    let orch = state.orchestrator.clone();
    let sid = q.session_id;
    match tokio::task::spawn_blocking(move || orch.get_catalog(sid.as_deref())).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            format!("orchestrator catalog join error: {}", e),
        ),
    }
}

pub(crate) async fn api_orchestrator_profiles(State(state): State<AppState>) -> Response {
    Json(json!({
        "default_profile": state.orchestrator.get_default_profile_id(),
        "profiles": state.orchestrator.list_profiles(),
    }))
    .into_response()
}

pub(crate) async fn api_orchestrator_upsert_profile(
    State(state): State<AppState>,
    AxumPath(profile_id): AxumPath<String>,
    Json(payload): Json<Value>,
) -> Response {
    match state.orchestrator.upsert_profile(&profile_id, &payload) {
        Ok(saved) => Json(json!({ "ok": true, "profile": saved })).into_response(),
        Err(e) => orch_err_resp(e),
    }
}

pub(crate) async fn api_orchestrator_delete_profile(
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
pub(crate) struct OrchProfileIdBody {
    profile_id: String,
}

pub(crate) async fn api_orchestrator_set_default(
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

pub(crate) async fn api_orchestrator_set_session_profile(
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

pub(crate) async fn api_orchestrator_delegate(
    State(state): State<AppState>,
    Json(req): Json<DelegateRequest>,
) -> Response {
    match state.orchestrator.delegate(req).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => orch_err_resp(e),
    }
}

pub(crate) async fn api_orchestrator_list_jobs(State(state): State<AppState>) -> Response {
    let jobs = state.orchestrator.list_async_jobs().await;
    Json(json!({ "ok": true, "jobs": jobs })).into_response()
}

pub(crate) async fn api_orchestrator_job_status(
    State(state): State<AppState>,
    AxumPath(delegation_id): AxumPath<String>,
) -> Response {
    let val = state.orchestrator.get_delegation_status(&delegation_id).await;
    Json(val).into_response()
}

#[derive(Deserialize)]
pub(crate) struct OrchSteerBody {
    sub_session_id: String,
    message: String,
    #[serde(default)]
    mode: Option<String>,
}

pub(crate) async fn api_orchestrator_steer(
    State(state): State<AppState>,
    Json(body): Json<OrchSteerBody>,
) -> Response {
    match state
        .orchestrator
        .steer_subagent(&body.sub_session_id, &body.message, body.mode.as_deref())
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => orch_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct OrchFanoutBody {
    tasks: Vec<Value>,
    #[serde(default)]
    parent_session_id: Option<String>,
    #[serde(default = "default_fanout_conc")]
    max_concurrency: usize,
}

pub(crate) fn default_fanout_conc() -> usize {
    3
}

#[derive(Deserialize)]
pub(crate) struct OrchDispatchBody {
    parent_session_id: String,
    #[serde(default)]
    raw_user_text: String,
    tasks: Vec<Value>,
    #[serde(default)]
    max_concurrency: usize,
}

pub(crate) async fn api_orchestrator_dispatch(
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

pub(crate) async fn api_orchestrator_fanout(
    State(state): State<AppState>,
    Json(body): Json<OrchFanoutBody>,
) -> Response {
    let val = state
        .orchestrator
        .fanout(body.tasks, body.parent_session_id, body.max_concurrency)
        .await;
    Json(val).into_response()
}
