//! Multi-project Program dispatch, consensus board, and unified Inbox routes.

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

pub(crate) async fn api_list_programs(State(state): State<AppState>) -> Response {
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || orlo_core::program::list_programs(&dir, 100)).await {
        Ok(Ok(items)) => Json(json!({ "programs": items, "_engine": "rust-native" })).into_response(),
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e),
        Err(e) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()),
    }
}

pub(crate) async fn api_create_program(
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

pub(crate) async fn api_get_program(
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

pub(crate) async fn api_delete_program(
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

pub(crate) async fn api_dispatch_program(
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

pub(crate) async fn api_convene_program_board(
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
pub(crate) struct DecideProgramBoardBody {
    #[serde(default)]
    selected_option_id: Option<String>,
    approve: bool,
    #[serde(default)]
    note: String,
}

pub(crate) async fn api_decide_program_board(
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

pub(crate) async fn api_evolve_program(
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

pub(crate) async fn build_inbox_items(state: &AppState) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    let dir = state.data_dir.clone();
    let (waiting_runs, proposals, failed_bots, pending_boards) = tokio::task::spawn_blocking(move || {
        let wr = store::list_runs(&dir, 50, Some("WAITING_HUMAN")).unwrap_or_default();
        let pr = store::list_proposals_typed(&dir, Some("PENDING")).unwrap_or_default();
        let fb = store::list_active_failed_bot_runs(&dir, 15).unwrap_or_default();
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
        let purpose = perm.get("purpose").and_then(|v| v.as_str()).unwrap_or("").trim();
        let summary_text = if purpose.is_empty() {
            format!("会话「{}」请求操作授权", stitle)
        } else {
            format!("目的：{}（来自会话「{}」）", purpose, stitle)
        };
        items.push(json!({
            "id": format!("perm:{}:{}", sid, rid),
            "kind": "pending_permission",
            "severity": "high",
            "title": format!("Agent 权限请求 · {}", ttitle),
            "summary": summary_text,
            "purpose": if purpose.is_empty() { Value::Null } else { json!(purpose) },
            "action_category": perm.get("action_category").cloned().unwrap_or(Value::Null),
            "target_preview": perm.get("target_preview").cloned().unwrap_or(Value::Null),
            "privacy_warning": perm.get("privacy_warning").cloned().unwrap_or(Value::Null),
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

pub(crate) async fn api_get_inbox(State(state): State<AppState>) -> Response {
    let items = build_inbox_items(&state).await;
    let total = items.len();
    let dir = state.data_dir.clone();
    let privacy_enabled = tokio::task::spawn_blocking(move || {
        orlo_core::privacy::PrivacyGate::from_data_dir(&dir).enabled
    })
    .await
    .unwrap_or(true);
    Json(json!({
        "items": items,
        "total": total,
        "privacy_enabled": privacy_enabled,
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct DismissInboxAlertBody {
    #[serde(default)]
    bot_run_id: Option<String>,
    #[serde(default)]
    all_alerts: bool,
}

pub(crate) async fn api_dismiss_inbox_alert(
    State(state): State<AppState>,
    body: Option<Json<DismissInboxAlertBody>>,
) -> Response {
    let payload = body.map(|Json(b)| b).unwrap_or_default();
    let target = if payload.all_alerts {
        None
    } else {
        payload.bot_run_id.filter(|s| !s.trim().is_empty())
    };
    let dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || store::dismiss_bot_run_alerts(&dir, target.as_deref()))
        .await
    {
        Ok(Ok(dismissed)) => {
            let _ = state.events_tx.send(json!({
                "type": "inbox_updated",
                "dismissed": dismissed,
            }));
            Json(json!({
                "ok": true,
                "dismissed": dismissed,
            }))
            .into_response()
        }
        Ok(Err(e)) => structured_error(StatusCode::INTERNAL_SERVER_ERROR, "dismiss_failed", e),
        Err(e) => structured_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            e.to_string(),
        ),
    }
}
