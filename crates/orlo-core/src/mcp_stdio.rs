//! Pure-Rust Stdio MCP Server (`orlo mcp`) exposing all 19 `wf_*` tools via JSON-RPC 2.0.
//!
//! Hard invariants matching `runtime/mcp_server.py`:
//! - NO tool can approve an L2 `WAITING_HUMAN` gate.
//! - `orlo_resume_retry` refuses `WAITING_HUMAN` runs.
//! - Every payload passes through `PrivacyGate` / `RunEngine::build_ai_view`.
//! - `orlo_list` strips sensitive local tool keys (`uartd_bin`, `bridge_script`, `client_script`, `mcp`, `env`, `command`, `args`).
//! - Built-in batched workspace acceleration tools (`orlo_batch_search`, `orlo_batch_read`,
//!   `orlo_batch_edit`, `orlo_run_checks`) run purely in Rust with workspace sandboxing,
//!   read deduplication cache, and `<= 8800`-char compact output caps.

use crate::batch_tools::{
    exec_batch_edit, exec_batch_read, exec_batch_search, exec_run_checks, BatchToolState,
};
use crate::engine::RunEngine;
use crate::memory::{self, MemoryCreateInput, MemorySearchInput};
use crate::privacy::PrivacyGate;
use crate::store;
use crate::supervisor::SupervisorManager;
use crate::swarm::SwarmEngine;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, Mutex};

const SENSITIVE_TOOL_KEYS: &[&str] = &[
    "uartd_bin",
    "bridge_script",
    "client_script",
    "mcp",
    "env",
    "command",
    "args",
];

fn tool_definitions() -> Value {
    json!([
        {
            "name": "orlo_list",
            "description": "List all deterministic workflows (with schemas and step risk levels) plus sanitized external tool metadata.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "orlo_start",
            "description": "Start a workflow run. L2 high-risk steps automatically suspend into WAITING_HUMAN.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workflow_id": { "type": "string" },
                    "params": { "type": "object" }
                },
                "required": ["workflow_id"]
            }
        },
        {
            "name": "orlo_inspect",
            "description": "Inspect a workflow run's status, step metrics, artifacts, and Privacy-Gate-sanitized suspend snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": { "run_id": { "type": "string" } },
                "required": ["run_id"]
            }
        },
        {
            "name": "orlo_resume_retry",
            "description": "Resume a WAITING_AI or FAILED run from its checkpoint with patched parameters. Cannot bypass L2 human gates.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "run_id": { "type": "string" },
                    "param_patch": { "type": "object" },
                    "diagnosis": { "type": "string" }
                },
                "required": ["run_id"]
            }
        },
        {
            "name": "orlo_query_knowledge",
            "description": "Search private knowledge/ (platforms, playbooks, skills) and return Privacy-Gate-sanitized excerpts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "max_hits": { "type": "integer" }
                },
                "required": ["query"]
            }
        },
        {
            "name": "orlo_propose_evolution",
            "description": "Submit an After-Run Evolution Proposal (playbook_rule | playbook_note | retire_rule) for human review.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": { "type": "string" },
                    "title": { "type": "string" },
                    "rationale": { "type": "string" },
                    "target_file": { "type": "string" },
                    "payload": { "type": "object" },
                    "run_id": { "type": "string" }
                },
                "required": ["kind", "title", "rationale", "target_file", "payload"]
            }
        },
        {
            "name": "orlo_list_proposals",
            "description": "List After-Run Evolution Proposals (optionally filtered by PENDING | ACCEPTED | REJECTED).",
            "inputSchema": {
                "type": "object",
                "properties": { "status": { "type": "string" } }
            }
        },
        {
            "name": "orlo_locks",
            "description": "List currently active hardware/resource locks (COM ports, test jigs, etc.).",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "orlo_memory_search",
            "description": "Hybrid search (FTS5 BM25 + entity + scope + recency) over the local Memory Bank.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "project_id": { "type": "string" },
                    "scope": { "type": "string" },
                    "kind": { "type": "string" },
                    "top_k": { "type": "integer" }
                },
                "required": ["query"]
            }
        },
        {
            "name": "orlo_memory_save",
            "description": "Save an enduring preference, project fact, decision, lesson, or directive into local Memory Bank.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "content": { "type": "string" },
                    "scope": { "type": "string" },
                    "project_id": { "type": "string" },
                    "kind": { "type": "string" },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "importance": { "type": "integer" },
                    "supersede_id": { "type": "string" }
                },
                "required": ["title", "content"]
            }
        },
        {
            "name": "orlo_memory_invalidate",
            "description": "Mark an outdated or superseded memory as bi-temporally invalidated (preserves audit history).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "memory_id": { "type": "string" },
                    "superseded_by": { "type": "string" }
                },
                "required": ["memory_id"]
            }
        },
        {
            "name": "orlo_memory_list",
            "description": "List active memories in the local Memory Bank.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scope": { "type": "string" },
                    "project_id": { "type": "string" },
                    "kind": { "type": "string" },
                    "limit": { "type": "integer" }
                }
            }
        },
        {
            "name": "orlo_acp_catalog",
            "description": "List available local ACP engines and active multi-ACP orchestrator role bindings.",
            "inputSchema": {
                "type": "object",
                "properties": { "session_id": { "type": "string" } }
            }
        },
        {
            "name": "orlo_acp_delegate",
            "description": "Delegate a sub-task to another local ACP engine with narrow-only safety rails.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "prompt": { "type": "string" },
                    "parent_session_id": { "type": "string" },
                    "role": { "type": "string" },
                    "provider_id": { "type": "string" },
                    "model": { "type": "string" },
                    "effort": { "type": "string" },
                    "supervision_mode": { "type": "string" },
                    "permission_policy": { "type": "string" },
                    "inherit_memory": { "type": "boolean" },
                    "timeout_sec": { "type": "number" }
                },
                "required": ["prompt"]
            }
        },
        {
            "name": "orlo_acp_fanout",
            "description": "Concurrently delegate multiple heterogeneous sub-tasks across different local ACP engines.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tasks": { "type": "array", "items": { "type": "object" } },
                    "parent_session_id": { "type": "string" },
                    "max_concurrency": { "type": "integer" }
                },
                "required": ["tasks"]
            }
        },
        {
            "name": "orlo_batch_search",
            "description": "Run up to 16 parallel workspace searches (text, regex, glob, or read-only git status/diff/log/branch/show) in one call. Skips node_modules/target/runs/lockfiles and caps output <= 8800 chars.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "queries": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "type": { "type": "string", "enum": ["text", "regex", "glob", "git"] },
                                "pattern": { "type": "string" },
                                "path": { "type": "string" },
                                "glob": { "type": "string" },
                                "case_sensitive": { "type": "boolean" },
                                "output_mode": { "type": "string", "enum": ["content", "files_with_matches", "count"] },
                                "max_results": { "type": "integer" }
                            },
                            "required": ["type", "pattern"]
                        }
                    },
                    "max_chars": { "type": "integer" }
                },
                "required": ["queries"]
            }
        },
        {
            "name": "orlo_batch_read",
            "description": "Read up to 20 workspace files, line ranges, or symbol outlines (outline=true) in one call. Includes session-level unchanged-file deduplication cache to avoid re-sending unmodified files and saves tokens.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "files": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "start_line": { "type": "integer" },
                                "end_line": { "type": "integer" },
                                "outline": { "type": "boolean" }
                            },
                            "required": ["path"]
                        }
                    },
                    "paths": { "type": "array", "items": { "type": "string" } },
                    "outline": { "type": "boolean" },
                    "max_chars": { "type": "integer" }
                }
            }
        },
        {
            "name": "orlo_batch_edit",
            "description": "Atomically apply multi-hunk edits or file creations across up to 30 workspace files in one call (all hunks validated before writing; CRLF-aware; auto-invalidates read dedup cache).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "edits": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "hunks": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "target": { "type": "string" },
                                            "replacement": { "type": "string" },
                                            "replace_all": { "type": "boolean" }
                                        },
                                        "required": ["target", "replacement"]
                                    }
                                },
                                "create": { "type": "string" },
                                "overwrite": { "type": "boolean" }
                            },
                            "required": ["path"]
                        }
                    },
                    "dry_run": { "type": "boolean" }
                },
                "required": ["edits"]
            }
        },
        {
            "name": "orlo_run_checks",
            "description": "Run up to 8 non-interactive build/lint/test commands concurrently inside the workspace. Collapses passing checks to 1-line summaries and head+tail folds failures (<= 8800 chars).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "commands": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "command": { "type": "string" },
                                "cwd": { "type": "string" },
                                "timeout_sec": { "type": "integer" }
                            },
                            "required": ["command"]
                        }
                    },
                    "output_mode": { "type": "string", "enum": ["compact", "full"] },
                    "max_chars": { "type": "integer" }
                },
                "required": ["commands"]
            }
        },
        {
            "name": "orlo_theme",
            "description": "Inspect, create/update, apply, or reset Orlo Studio themes via the open Theme API (live-broadcasts theme_updated SSE to connected browsers).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "get_active", "save", "apply", "reset", "delete"]
                    },
                    "theme_id": { "type": "string" },
                    "name": { "type": "string" },
                    "description": { "type": "string" },
                    "mode": { "type": "string", "enum": ["dark", "light"] },
                    "style": { "type": "string", "enum": ["apple", "google", "soft", "graphite"] },
                    "custom_colors": { "type": "object" },
                    "tokens": { "type": "object" },
                    "wallpaper": { "type": "object" },
                    "apply": { "type": "boolean" }
                },
                "required": ["action"]
            }
        }
    ])
}

fn sanitize_tools_summary(data_dir: &Path, gate: &PrivacyGate) -> Value {
    let raw = crate::mcp::load_tools_merged(data_dir);
    let mut cleaned = Map::new();
    for (tid, cfg) in raw {
        if let Some(obj) = cfg.as_object() {
            let mut sub = Map::new();
            for (k, v) in obj {
                if !SENSITIVE_TOOL_KEYS.contains(&k.as_str()) {
                    sub.insert(k.clone(), v.clone());
                }
            }
            cleaned.insert(tid, Value::Object(sub));
        }
    }
    gate.sanitize_json(&Value::Object(cleaned))
}

fn query_knowledge_local(data_dir: &Path, query: &str, max_hits: usize, gate: &PrivacyGate) -> Value {
    let kdir = data_dir.join("knowledge");
    let q_low = query.trim().to_ascii_lowercase();
    let mut hits = Vec::new();
    if kdir.is_dir() {
        let mut stack = vec![kdir.clone()];
        let mut files = Vec::new();
        while let Some(dir) = stack.pop() {
            if let Ok(rd) = fs::read_dir(&dir) {
                for e in rd.flatten() {
                    let p = e.path();
                    if p.is_dir() {
                        stack.push(p);
                    } else if p.is_file() {
                        let ext = p
                            .extension()
                            .and_then(|s| s.to_str())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        if matches!(ext.as_str(), "md" | "json" | "yaml" | "yml" | "txt") {
                            files.push(p);
                        }
                    }
                }
            }
        }
        files.sort();
        for p in files {
            let text = fs::read_to_string(&p).unwrap_or_default();
            let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            let text_low = text.to_ascii_lowercase();
            let fname_low = fname.to_ascii_lowercase();
            if q_low.is_empty() || text_low.contains(&q_low) || fname_low.contains(&q_low) {
                let chars: Vec<char> = text.chars().collect();
                let match_char_pos = if q_low.is_empty() {
                    0
                } else {
                    text_low
                        .find(&q_low)
                        .map(|byte_idx| text[..byte_idx].chars().count())
                        .unwrap_or(0)
                };
                let start = match_char_pos.saturating_sub(120);
                let end = (start + 500).min(chars.len());
                let excerpt: String = chars[start..end].iter().collect();
                let rel = p
                    .strip_prefix(data_dir)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");
                hits.push(json!({
                    "file": rel,
                    "excerpt": gate.sanitize_text(&excerpt),
                }));
                if hits.len() >= max_hits.clamp(1, 50) {
                    break;
                }
            }
        }
    }
    gate.sanitize_json(&json!({ "query": query, "hits": hits }))
}

async fn orchestrator_api_call(
    method: &str,
    path: &str,
    payload: Option<Value>,
    timeout_sec: f64,
) -> Value {
    let base = std::env::var("ORLO_API_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:8765".to_string())
        .trim_end_matches('/')
        .to_string();
    let token = std::env::var("ORLO_API_TOKEN").unwrap_or_default();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs_f64(timeout_sec.clamp(5.0, 300.0)))
        .build()
        .unwrap_or_default();
    let url = format!("{}{}", base, path);
    let mut req = match method {
        "GET" => client.get(&url),
        "PUT" => client.put(&url).json(&payload.unwrap_or_else(|| json!({}))),
        "DELETE" => client.delete(&url),
        _ => client.post(&url).json(&payload.unwrap_or_else(|| json!({}))),
    };
    if !token.trim().is_empty() {
        req = req.bearer_auth(token.trim());
    }
    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if status.as_u16() >= 400 {
                let snippet: String = text.chars().take(300).collect();
                json!({ "ok": false, "error": format!("HTTP {}: {}", status.as_u16(), snippet) })
            } else {
                serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({ "raw": text }))
            }
        }
        Err(e) => {
            json!({ "ok": false, "error": format!("Orchestrator API unreachable ({}): {}", url, e) })
        }
    }
}

pub async fn call_mcp_tool(engine: &Arc<RunEngine>, name: &str, args: &Value) -> (Value, bool) {
    let batch_state = Arc::new(Mutex::new(BatchToolState::from_env_or_data_dir(
        &engine.data_dir,
    )));
    call_mcp_tool_with_state(engine, &batch_state, name, args).await
}

pub async fn call_mcp_tool_with_state(
    engine: &Arc<RunEngine>,
    batch_state: &Arc<Mutex<BatchToolState>>,
    name: &str,
    args: &Value,
) -> (Value, bool) {
    let data_dir = &engine.data_dir;
    let gate = PrivacyGate::from_data_dir(data_dir);
    let a = args.as_object().cloned().unwrap_or_default();

    let res: Result<Value, String> = match name {
        "orlo_list" => {
            let wfs = crate::ir::list_workflows_metadata(data_dir);
            let tools = sanitize_tools_summary(data_dir, &gate);
            Ok(gate.sanitize_json(&json!({ "workflows": wfs, "tools": tools })))
        }
        "orlo_start" => {
            let wid = a
                .get("workflow_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let params = a.get("params").cloned();
            let trigger_source = std::env::var("ORLO_PARENT_SESSION_ID")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(|sid| format!("thread:{}", sid))
                .unwrap_or_else(|| "mcp".to_string());
            engine
                .start_and_execute(&wid, params, &trigger_source)
                .await
                .map(|r| {
                    let mut view = engine.build_ai_view(&r);
                    if let Some(m) = view.as_object_mut() {
                        m.insert("trigger_source".to_string(), json!(r.trigger_source));
                    }
                    view
                })
                .map_err(|e| e.message)
        }
        "orlo_inspect" => {
            let rid = a.get("run_id").and_then(|v| v.as_str()).unwrap_or("");
            match store::get_run(data_dir, rid) {
                Ok(Some(r)) => Ok(engine.build_ai_view(&r)),
                Ok(None) => Ok(gate.sanitize_json(&json!({ "error": format!("Run not found: {}", rid) }))),
                Err(e) => Err(e),
            }
        }
        "orlo_resume_retry" => {
            let rid = a
                .get("run_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let patch = a.get("param_patch").and_then(|v| v.as_object()).cloned();
            let diag = a.get("diagnosis").and_then(|v| v.as_str()).unwrap_or("");
            match engine.resume_retry(&rid, patch, diag, "mcp_ai").await {
                Ok(r) => Ok(engine.build_ai_view(&r)),
                Err(e) => Ok(gate.sanitize_json(&json!({ "error": e.message, "run_id": rid }))),
            }
        }
        "orlo_query_knowledge" => {
            let q = a.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let max_hits = a.get("max_hits").and_then(|v| v.as_u64()).unwrap_or(8) as usize;
            Ok(query_knowledge_local(data_dir, q, max_hits, &gate))
        }
        "orlo_propose_evolution" => {
            let kind = a.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            let title = a.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let rationale = a.get("rationale").and_then(|v| v.as_str()).unwrap_or("");
            let target_file = a.get("target_file").and_then(|v| v.as_str()).unwrap_or("");
            let payload = a.get("payload").cloned().unwrap_or_else(|| json!({}));
            let run_id = a.get("run_id").and_then(|v| v.as_str());
            match engine
                .evolution
                .create_proposal(kind, title, rationale, target_file, payload, run_id)
            {
                Ok(p) => Ok(gate.sanitize_json(&serde_json::to_value(p).unwrap_or_default())),
                Err(e) => Ok(gate.sanitize_json(&json!({ "error": e }))),
            }
        }
        "orlo_list_proposals" => {
            let status = a.get("status").and_then(|v| v.as_str());
            engine.evolution.list_proposals(status).map(|list| {
                gate.sanitize_json(&serde_json::to_value(list).unwrap_or_else(|_| json!([])))
            })
        }
        "orlo_locks" => store::list_locks(data_dir).map(|list| {
            gate.sanitize_json(&serde_json::to_value(list).unwrap_or_else(|_| json!([])))
        }),
        "orlo_memory_search" => {
            let query = a
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let q_echo = query.clone();
            let input = MemorySearchInput {
                query,
                scope: a.get("scope").and_then(|v| v.as_str()).map(String::from),
                project_id: a.get("project_id").and_then(|v| v.as_str()).map(String::from),
                kind: a.get("kind").and_then(|v| v.as_str()).map(String::from),
                top_k: a.get("top_k").and_then(|v| v.as_u64()).unwrap_or(8) as usize,
                ..Default::default()
            };
            memory::search_memories(data_dir, &input)
                .map(|hits| gate.sanitize_json(&json!({ "query": q_echo, "hits": hits })))
        }
        "orlo_memory_save" => {
            let title = a
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let content = a
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let tags = a.get("tags").and_then(|v| v.as_array()).map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect::<Vec<_>>()
            });
            match memory::add_memory(
                data_dir,
                MemoryCreateInput {
                    title,
                    content,
                    scope: a.get("scope").and_then(|v| v.as_str()).map(String::from),
                    project_id: a.get("project_id").and_then(|v| v.as_str()).map(String::from),
                    kind: a.get("kind").and_then(|v| v.as_str()).map(String::from),
                    tags,
                    importance: a.get("importance").and_then(|v| v.as_i64()),
                    supersede_id: a.get("supersede_id").and_then(|v| v.as_str()).map(String::from),
                    auto_dedupe: true,
                    ..Default::default()
                },
            ) {
                Ok(v) => Ok(gate.sanitize_json(&v)),
                Err(e) => Ok(gate.sanitize_json(&json!({ "error": e }))),
            }
        }
        "orlo_memory_invalidate" => {
            let mid = a.get("memory_id").and_then(|v| v.as_str()).unwrap_or("");
            match memory::invalidate_memory(data_dir, mid) {
                Ok(v) => Ok(gate.sanitize_json(&v)),
                Err(e) => Ok(gate.sanitize_json(&json!({ "error": e }))),
            }
        }
        "orlo_memory_list" => {
            let lim = a.get("limit").and_then(|v| v.as_u64()).unwrap_or(20) as usize;
            memory::list_memories(
                data_dir,
                a.get("scope").and_then(|v| v.as_str()),
                a.get("project_id").and_then(|v| v.as_str()),
                a.get("kind").and_then(|v| v.as_str()),
                false,
                lim,
            )
            .map(|v| gate.sanitize_json(&v))
        }
        "orlo_acp_catalog" => {
            let sid = a.get("session_id").and_then(|v| v.as_str()).unwrap_or("");
            let path = if sid.is_empty() {
                "/api/orchestrator/catalog".to_string()
            } else {
                format!("/api/orchestrator/catalog?session_id={}", sid)
            };
            Ok(gate.sanitize_json(&orchestrator_api_call("GET", &path, None, 15.0).await))
        }
        "orlo_acp_delegate" => {
            let timeout = a.get("timeout_sec").and_then(|v| v.as_f64()).unwrap_or(180.0);
            let val = orchestrator_api_call(
                "POST",
                "/api/orchestrator/delegate",
                Some(args.clone()),
                timeout + 15.0,
            )
            .await;
            Ok(gate.sanitize_json(&val))
        }
        "orlo_acp_fanout" => {
            let val = orchestrator_api_call(
                "POST",
                "/api/orchestrator/fanout",
                Some(args.clone()),
                300.0,
            )
            .await;
            Ok(gate.sanitize_json(&val))
        }
        "orlo_batch_search" => exec_batch_search(batch_state, &gate, args)
            .await
            .map(Value::String),
        "orlo_batch_read" => exec_batch_read(batch_state, &gate, args)
            .await
            .map(Value::String),
        "orlo_batch_edit" => exec_batch_edit(batch_state, &gate, args)
            .await
            .map(Value::String),
        "orlo_run_checks" => exec_run_checks(batch_state, &gate, args)
            .await
            .map(Value::String),
        "orlo_theme" => {
            let action = a
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("list")
                .trim()
                .to_ascii_lowercase();
            let val = match action.as_str() {
                "list" => orchestrator_api_call("GET", "/api/themes", None, 15.0).await,
                "get_active" => orchestrator_api_call("GET", "/api/themes/active", None, 15.0).await,
                "reset" => orchestrator_api_call("POST", "/api/themes/reset", Some(json!({})), 15.0).await,
                "delete" => {
                    let tid = a.get("theme_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if tid.is_empty() {
                        json!({ "ok": false, "error": "theme_id is required for action=delete" })
                    } else {
                        orchestrator_api_call("DELETE", &format!("/api/themes/{}", tid), None, 15.0).await
                    }
                }
                "apply" => {
                    let mut body = Map::new();
                    if let Some(tid) = a.get("theme_id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                        body.insert("custom_theme_id".to_string(), json!(tid.trim()));
                    }
                    for k in ["mode", "style", "custom_colors", "tokens", "wallpaper"] {
                        if let Some(v) = a.get(k) {
                            body.insert(k.to_string(), v.clone());
                        }
                    }
                    orchestrator_api_call("POST", "/api/themes/apply", Some(Value::Object(body)), 15.0).await
                }
                "save" => {
                    let mut body = Map::new();
                    if let Some(tid) = a.get("theme_id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                        body.insert("id".to_string(), json!(tid.trim()));
                    }
                    if let Some(style) = a.get("style").and_then(|v| v.as_str()) {
                        body.insert("base_style".to_string(), json!(style));
                    }
                    for k in ["name", "description", "mode", "custom_colors", "tokens", "wallpaper"] {
                        if let Some(v) = a.get(k) {
                            body.insert(k.to_string(), v.clone());
                        }
                    }
                    body.insert(
                        "apply".to_string(),
                        json!(a.get("apply").and_then(|v| v.as_bool()).unwrap_or(true)),
                    );
                    body.insert("source".to_string(), json!("agent"));
                    orchestrator_api_call("POST", "/api/themes", Some(Value::Object(body)), 15.0).await
                }
                other => json!({ "ok": false, "error": format!("Unsupported wf_theme action: {}", other) }),
            };
            Ok(gate.sanitize_json(&val))
        }
        other => Err(format!("Unknown MCP tool: {}", other)),
    };

    match res {
        Ok(v) => (v, false),
        Err(err) => (gate.sanitize_json(&json!({ "error": err })), true),
    }
}

/// Handles a single JSON-RPC 2.0 MCP message (returns `None` for notifications).
pub async fn handle_rpc_message(engine: &Arc<RunEngine>, msg: &Value) -> Option<Value> {
    let batch_state = Arc::new(Mutex::new(BatchToolState::from_env_or_data_dir(
        &engine.data_dir,
    )));
    handle_rpc_message_with_state(engine, &batch_state, msg).await
}

pub async fn handle_rpc_message_with_state(
    engine: &Arc<RunEngine>,
    batch_state: &Arc<Mutex<BatchToolState>>,
    msg: &Value,
) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    if id.is_none() || id.as_ref().map(|v| v.is_null()).unwrap_or(true) {
        return None;
    }
    let rpc_id = id.unwrap();

    match method {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": {
                    "name": "orlo-runtime",
                    "version": "2.0.7"
                }
            }
        })),
        "ping" => Some(json!({ "jsonrpc": "2.0", "id": rpc_id, "result": {} })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": { "tools": tool_definitions() }
        })),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let (payload, is_error) =
                call_mcp_tool_with_state(engine, batch_state, name, &args).await;
            let txt = match payload {
                Value::String(s) => s,
                other => serde_json::to_string_pretty(&other).unwrap_or_else(|_| "{}".to_string()),
            };
            Some(json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "content": [{ "type": "text", "text": txt }],
                    "isError": is_error
                }
            }))
        }
        other => Some(json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "error": { "code": -32601, "message": format!("Method not found: {}", other) }
        })),
    }
}

/// Serves the pure-Rust `orlo-runtime` MCP server over stdio (`orlo mcp`).
pub async fn serve_stdio(data_dir: PathBuf) {
    let (tx, _) = broadcast::channel(64);
    let batch_state = Arc::new(Mutex::new(BatchToolState::from_env_or_data_dir(&data_dir)));
    let sup = SupervisorManager::new(data_dir.clone(), tx.clone());
    let swarm = Arc::new(SwarmEngine::new());
    let engine = RunEngine::new(data_dir, sup, swarm, tx);

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(resp) = handle_rpc_message_with_state(&engine, &batch_state, &msg).await {
            let out = format!("{}\n", resp);
            if stdout.write_all(out.as_bytes()).await.is_err() {
                break;
            }
            let _ = stdout.flush().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn mcp_exposes_batch_tools_preserves_l2_invariant_and_dedups_reads() {
        let dir = std::env::temp_dir().join(format!(
            "ade_mcp_batch_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(dir.join("src")).unwrap();
        let big = (1..=25)
            .map(|i| format!("pub fn item_{:02}() -> usize {{ {} }}", i, i))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(dir.join("src").join("mod.rs"), &big).unwrap();

        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(dir.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(dir.clone(), sup, swarm, tx);
        let batch_state = Arc::new(Mutex::new(BatchToolState::new(dir.clone())));

        let list_resp = handle_rpc_message_with_state(
            &engine,
            &batch_state,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
        )
        .await
        .unwrap();
        let tools = list_resp["result"]["tools"].as_array().unwrap();
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"orlo_batch_search"));
        assert!(names.contains(&"orlo_batch_read"));
        assert!(names.contains(&"orlo_batch_edit"));
        assert!(names.contains(&"orlo_run_checks"));
        assert!(names.contains(&"orlo_theme"));
        assert!(
            !names.iter().any(|n| n.contains("approve")),
            "L2 human gate invariant violated: {:?}",
            names
        );

        let r1 = handle_rpc_message_with_state(
            &engine,
            &batch_state,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "orlo_batch_read",
                    "arguments": { "files": [{ "path": "src/mod.rs" }] }
                }
            }),
        )
        .await
        .unwrap();
        let t1 = r1["result"]["content"][0]["text"].as_str().unwrap();
        assert!(t1.contains("pub fn item_01()"), "t1: {}", t1);

        let r2 = handle_rpc_message_with_state(
            &engine,
            &batch_state,
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "orlo_batch_read",
                    "arguments": { "files": [{ "path": "src/mod.rs" }] }
                }
            }),
        )
        .await
        .unwrap();
        let t2 = r2["result"]["content"][0]["text"].as_str().unwrap();
        assert!(t2.contains("未变更跳过重传"), "Expected dedup hit via JSON-RPC: {}", t2);

        let _ = fs::remove_dir_all(&dir);
    }
}
