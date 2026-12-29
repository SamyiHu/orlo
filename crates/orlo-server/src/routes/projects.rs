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
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => git_err_resp(e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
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
