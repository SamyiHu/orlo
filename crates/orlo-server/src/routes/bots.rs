//! Automation Bots, Webhooks, and Swarm live control-plane routes.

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

pub(crate) async fn api_list_bots(State(state): State<AppState>) -> Response {
    Json(json!({ "bots": state.bots.list_bots(), "_engine": "rust-native" })).into_response()
}

pub(crate) async fn api_list_bot_templates() -> Response {
    Json(json!({ "templates": bots::get_bot_templates() })).into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct BotFeedQuery {
    bot_id: Option<String>,
    status: Option<String>,
    limit: Option<usize>,
}

pub(crate) async fn api_list_bot_feed(
    State(state): State<AppState>,
    Query(q): Query<BotFeedQuery>,
) -> Response {
    let feed = state
        .bots
        .list_feed(q.bot_id.as_deref(), q.status.as_deref(), q.limit.unwrap_or(60).clamp(1, 200));
    Json(json!({ "feed": feed })).into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct GenerateBotDraftBody {
    #[serde(default)]
    prompt: String,
}

pub(crate) async fn api_generate_bot_draft(Json(body): Json<GenerateBotDraftBody>) -> Response {
    Json(json!({ "draft": bots::generate_bot_draft_from_prompt(&body.prompt) })).into_response()
}

pub(crate) async fn api_create_bot(
    State(state): State<AppState>,
    Json(cfg): Json<BotConfig>,
) -> Response {
    match state.bots.save_bot_config(cfg) {
        Ok(bot) => Json(json!({ "bot": bot })).into_response(),
        Err(e) => structured_error(StatusCode::BAD_REQUEST, "bad_request", e),
    }
}

pub(crate) async fn api_update_bot(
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

pub(crate) async fn api_delete_bot(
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
pub(crate) struct BotRunsQuery {
    bot_id: Option<String>,
    limit: Option<usize>,
}

pub(crate) async fn api_list_bot_runs(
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
pub(crate) struct ToggleBotBody {
    enabled: bool,
}

pub(crate) async fn api_toggle_bot(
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
pub(crate) struct TriggerBotBody {
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    bypass_cooldown: Option<bool>,
}

pub(crate) async fn api_trigger_bot(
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
pub(crate) struct DryRunBotBody {
    #[serde(default)]
    sample_file: Option<String>,
    #[serde(default)]
    sample_text: Option<String>,
    #[serde(default)]
    execute_target: Option<bool>,
}

pub(crate) async fn api_dry_run_bot(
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

pub(crate) async fn api_bot_webhook(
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

pub(crate) async fn api_get_swarm_run(
    State(state): State<AppState>,
    AxumPath(run_id): AxumPath<String>,
) -> Response {
    Json(state.swarm.snapshot(&run_id)).into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct SwarmSpawnBody {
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

pub(crate) async fn api_spawn_swarm_bot(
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
pub(crate) struct SwarmControlBody {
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

pub(crate) async fn api_control_swarm(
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
