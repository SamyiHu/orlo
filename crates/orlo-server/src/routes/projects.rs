//! Projects, Git Diff/Stage/Commit, Worktrees, and Quick Actions HTTP routes.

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
use orlo_core::git::{self, AddProjectOpts, GitError, UpdateProjectOpts};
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

pub(crate) async fn api_add_project(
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

pub(crate) async fn api_update_project(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<UpdateProjectOpts>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || git::update_project(&dir, &project_id, body)).await {
        Ok(Ok(project)) => Json(json!({ "ok": true, "project": project })).into_response(),
        Ok(Err(e)) => git_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_delete_project(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || git::remove_project(&dir, &project_id)).await {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => git_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_get_project_capabilities(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || git::get_project_capabilities(&dir, &project_id))
        .await
    {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => git_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_list_worktrees(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> Response {
    match git::list_worktrees(&state.data_dir, &project_id).await {
        Ok(wts) => Json(json!({ "project_id": project_id, "worktrees": wts })).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct CreateWorktreeBody {
    task_name: String,
    #[serde(default)]
    base_ref: Option<String>,
}

pub(crate) async fn api_create_worktree(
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
pub(crate) struct DeleteWorktreeQuery {
    worktree_path: String,
    #[serde(default)]
    force: bool,
}

pub(crate) async fn api_delete_worktree(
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
pub(crate) struct WorktreeQuery {
    worktree_path: Option<String>,
}

pub(crate) async fn api_get_project_diff(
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

pub(crate) async fn api_list_project_diff_files(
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
pub(crate) struct DiffFileQuery {
    path: String,
    #[serde(default)]
    worktree_path: Option<String>,
}

pub(crate) async fn api_get_project_diff_file(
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
pub(crate) struct RevertDiffBody {
    path: String,
    #[serde(default)]
    worktree_path: Option<String>,
}

pub(crate) async fn api_revert_project_diff_file(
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

#[derive(Deserialize)]
pub(crate) struct GitStageBody {
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    unstage: bool,
    #[serde(default)]
    worktree_path: Option<String>,
}

pub(crate) async fn api_git_stage(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<GitStageBody>,
) -> Response {
    match git::stage_files(
        &state.data_dir,
        &project_id,
        &body.paths,
        body.unstage,
        body.worktree_path.as_deref(),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct GitCommitBody {
    message: String,
    #[serde(default)]
    stage_all: bool,
    #[serde(default)]
    worktree_path: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct GitBranchesQuery {
    #[serde(default)]
    worktree_path: Option<String>,
}

pub(crate) async fn api_list_project_branches(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<GitBranchesQuery>,
) -> Response {
    match git::list_branches(&state.data_dir, &project_id, q.worktree_path.as_deref()).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct GitCheckoutBody {
    branch: String,
    #[serde(default)]
    create: bool,
    #[serde(default)]
    worktree_path: Option<String>,
}

pub(crate) async fn api_git_checkout(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<GitCheckoutBody>,
) -> Response {
    match git::checkout_branch(
        &state.data_dir,
        &project_id,
        &body.branch,
        body.create,
        body.worktree_path.as_deref(),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

pub(crate) async fn api_git_commit(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<GitCommitBody>,
) -> Response {
    match git::commit_changes(
        &state.data_dir,
        &project_id,
        &body.message,
        body.stage_all,
        body.worktree_path.as_deref(),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct GitSuggestCommitBody {
    #[serde(default)]
    worktree_path: Option<String>,
    #[serde(default)]
    draft: Option<String>,
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    use_ai: Option<bool>,
}

pub(crate) async fn api_git_suggest_commit_message(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    body: Option<Json<GitSuggestCommitBody>>,
) -> Response {
    let b = body.map(|j| j.0).unwrap_or_default();
    let draft_clean = b
        .draft
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mode = if draft_clean.is_some() {
        "polish"
    } else {
        "generate"
    };
    let use_ai = b.use_ai.unwrap_or(true);

    let ctx = match git::collect_commit_context(
        &state.data_dir,
        &project_id,
        b.worktree_path.as_deref(),
    )
    .await
    {
        Ok(c) => c,
        Err(e) => return git_err_resp(e),
    };

    if ctx.files.is_empty() && draft_clean.is_none() {
        return Json(json!({
            "message": "",
            "from_staged": false,
            "files": [],
            "source": "heuristic",
            "mode": mode,
            "provider_id": Value::Null,
            "fallback_reason": "no_changes",
        }))
        .into_response();
    }

    let fallback_msg = if !ctx.heuristic_message.is_empty() {
        ctx.heuristic_message.clone()
    } else {
        draft_clean.unwrap_or("").to_string()
    };

    if !use_ai {
        return Json(json!({
            "message": fallback_msg,
            "from_staged": ctx.from_staged,
            "files": ctx.files,
            "source": "heuristic",
            "mode": mode,
            "provider_id": Value::Null,
            "fallback_reason": "ai_disabled",
        }))
        .into_response();
    }

    let prompt = git::build_commit_message_prompt(&state.data_dir, &ctx, draft_clean);
    match state
        .supervisor
        .generate_oneshot_completion(b.provider_id.as_deref(), &prompt, Some(&ctx.cwd), 18)
        .await
    {
        Ok((raw_reply, used_provider)) => {
            if let Some(ai_msg) = git::sanitize_generated_commit_message(&raw_reply) {
                Json(json!({
                    "message": ai_msg,
                    "from_staged": ctx.from_staged,
                    "files": ctx.files,
                    "source": "ai",
                    "mode": mode,
                    "provider_id": used_provider,
                    "fallback_reason": Value::Null,
                }))
                .into_response()
            } else {
                Json(json!({
                    "message": fallback_msg,
                    "from_staged": ctx.from_staged,
                    "files": ctx.files,
                    "source": "heuristic",
                    "mode": mode,
                    "provider_id": used_provider,
                    "fallback_reason": "invalid_ai_output",
                }))
                .into_response()
            }
        }
        Err(reason) => Json(json!({
            "message": fallback_msg,
            "from_staged": ctx.from_staged,
            "files": ctx.files,
            "source": "heuristic",
            "mode": mode,
            "provider_id": Value::Null,
            "fallback_reason": reason,
        }))
        .into_response(),
    }
}

#[derive(Deserialize)]
pub(crate) struct GitWorktreeMergeBody {
    worktree_path: String,
    #[serde(default)]
    target_branch: Option<String>,
    #[serde(default)]
    strategy: String,
    #[serde(default)]
    commit_message: Option<String>,
    #[serde(default)]
    dry_run: bool,
    #[serde(default)]
    remove_worktree: bool,
}

pub(crate) async fn api_git_worktree_merge(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<GitWorktreeMergeBody>,
) -> Response {
    match git::merge_worktree(
        &state.data_dir,
        &project_id,
        git::MergeWorktreeOpts {
            worktree_path: body.worktree_path,
            target_branch: body.target_branch,
            strategy: body.strategy,
            commit_message: body.commit_message,
            dry_run: body.dry_run,
            remove_worktree: body.remove_worktree,
        },
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

pub(crate) async fn api_run_quick_action(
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

pub(crate) async fn api_list_projects(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || store::list_projects(&dir)).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct ProjectFilesQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    worktree_path: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

pub(crate) async fn api_list_project_files(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<ProjectFilesQuery>,
) -> Response {
    match git::list_project_files(
        &state.data_dir,
        &project_id,
        q.worktree_path.as_deref(),
        q.q.as_deref(),
        q.limit.unwrap_or(40),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(e) => git_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct FsPreviewQuery {
    path: String,
    #[serde(default)]
    cwd: Option<String>,
}

fn percent_encode_path_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.as_bytes() {
        let keep = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if keep {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub(crate) async fn api_fs_preview(
    State(state): State<AppState>,
    Query(q): Query<FsPreviewQuery>,
) -> Response {
    let dir = state.data_dir.clone();
    let raw_path = q.path;
    let cwd = q.cwd;
    match tokio::task::spawn_blocking(move || {
        let cwd_path = cwd.as_deref().map(std::path::Path::new);
        git::preview_local_file_with_cwd(&dir, cwd_path, &raw_path, 262_144)
    })
    .await
    {
        Ok(Ok(mut val)) => {
            let preview_kind = val
                .get("preview_kind")
                .and_then(|v| v.as_str())
                .unwrap_or("text")
                .to_string();
            let path_str = val
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let file_name = val
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !path_str.is_empty() && !file_name.is_empty() {
                let scope = if preview_kind == "html" {
                    Path::new(&path_str).parent().map(|p| {
                        PreviewAssetScope::Directory {
                            root_dir: p.to_path_buf(),
                        }
                    })
                } else if matches!(
                    preview_kind.as_str(),
                    "image" | "video" | "audio" | "pdf"
                ) {
                    Some(PreviewAssetScope::ExactFile(PathBuf::from(&path_str)))
                } else {
                    None
                };
                if let Some(sc) = scope {
                    if let Ok(mut reg) = state.preview_assets.lock() {
                        let cap_id = reg.register(sc);
                        let asset_url = format!(
                            "/api/fs/preview-asset/{}/{}",
                            cap_id,
                            percent_encode_path_segment(&file_name)
                        );
                        if let Some(obj) = val.as_object_mut() {
                            obj.insert("preview_asset_url".to_string(), json!(asset_url));
                        }
                    }
                }
            }
            Json(val).into_response()
        }
        Ok(Err(e)) => git_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_fs_preview_asset(
    State(state): State<AppState>,
    AxumPath((cap_id, rel_path)): AxumPath<(String, String)>,
    req_headers: HeaderMap,
) -> Response {
    let target_res = {
        let Ok(reg) = state.preview_assets.lock() else {
            return structured_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "lock_error",
                "预览资源锁异常",
            );
        };
        reg.resolve(&cap_id, &rel_path)
    };
    let file_path = match target_res {
        Ok(p) => p,
        Err(status) => {
            return structured_error(status, "preview_asset_denied", "预览资源不可访问或已过期");
        }
    };
    let bytes = match tokio::fs::read(&file_path).await {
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
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "pdf" => "application/pdf",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "txt" | "log" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(media));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=60"),
    );
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if ext == "svg" {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("sandbox"),
        );
    }
    if let Some(range_val) = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        let total = bytes.len();
        if let Some((start, end)) =
            crate::routes::workflows::parse_single_byte_range(range_val, total)
        {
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

#[derive(Deserialize)]
pub(crate) struct FsWriteBody {
    path: String,
    content: String,
    #[serde(default)]
    cwd: Option<String>,
}

pub(crate) async fn api_fs_write(
    State(state): State<AppState>,
    Json(body): Json<FsWriteBody>,
) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        let cwd_path = body.cwd.as_deref().map(std::path::Path::new);
        git::save_local_file_with_cwd(&dir, cwd_path, &body.path, &body.content, 1_048_576)
    })
    .await
    {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => git_err_resp(e),
        Err(e) => {
            structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string())
        }
    }
}
