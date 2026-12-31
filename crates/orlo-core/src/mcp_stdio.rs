//! Pure-Rust Stdio MCP Server (`wf mcp`) exposing all 19 `wf_*` tools via JSON-RPC 2.0.
//!
//! Hard invariants matching `runtime/mcp_server.py`:
//! - NO tool can approve an L2 `WAITING_HUMAN` gate.
//! - `orlo_resume_retry` refuses `WAITING_HUMAN` runs.
//! - Every payload passes through `PrivacyGate` / `RunEngine::build_ai_view`.
//! - `orlo_list` strips sensitive local tool keys (`uartd_bin`, `bridge_script`, `client_script`, `native_dock`, `mcp`, `env`, `command`, `args`).
//! - Built-in batched workspace acceleration tools (`orlo_batch_search`, `orlo_batch_read`,
//!   `orlo_batch_edit`, `orlo_run_checks`) run purely in Rust with workspace sandboxing,
//!   read deduplication cache, and `<= 8800`-char compact output caps.

use crate::batch_tools::{
    exec_batch_edit, exec_batch_read, exec_batch_search, exec_code_mode, exec_run_checks,
    BatchToolState,
};
use crate::engine::RunEngine;
use crate::memory::{self, MemoryCreateInput, MemorySearchInput};
use crate::privacy::PrivacyGate;
use crate::store;
use crate::supervisor::SupervisorManager;
use crate::swarm::SwarmEngine;
use serde_json::{json, Map, Value};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, Mutex};

const READONLY_BLOCKED_TOOLS: &[&str] = &[
    "orlo_start",
    "orlo_resume_retry",
    "orlo_batch_edit",
    "orlo_run_checks",
    "orlo_code_exec",
    "orlo_browser_open",
    "orlo_browser_act",
    "orlo_browser_eval",
    "orlo_browser_viewport",
    "orlo_desktop_act",
];

fn normalize_tool_pack_alias(raw: &str) -> String {
    let t = raw.trim();
    match t {
        "list_workflows" => "orlo_list".to_string(),
        "get_run_status" => "orlo_inspect".to_string(),
        "start_workflow_run" => "orlo_start".to_string(),
        "resume_workflow_run" => "orlo_resume_retry".to_string(),
        other => other.to_string(),
    }
}

/// Runtime Tool Pack & progressive-disclosure policy enforced by `wf mcp`.
#[derive(Debug, Clone, Default)]
pub struct McpRuntimePolicy {
    /// When `Some`, ONLY these tools are visible in `tools/list` and callable via `tools/call`.
    pub allowed_tools: Option<HashSet<String>>,
    /// Tools explicitly denied regardless of `allowed_tools`.
    pub denied_tools: HashSet<String>,
    /// Read-only triage mode hides/blocks mutating tools.
    pub readonly: bool,
    /// Optional sliding 60s tool-call rate limit derived from active Tool Packs.
    pub rate_limit_per_min: Option<u32>,
    /// Pinned workflow params force-merged into `orlo_start` (cannot be overridden by the agent).
    pub pinned_params: Map<String, Value>,
}

impl McpRuntimePolicy {
    pub fn from_env() -> Self {
        let allowed_tools = std::env::var("ORLO_ALLOWED_TOOLS")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .map(normalize_tool_pack_alias)
                    .filter(|s| !s.is_empty())
                    .collect::<HashSet<String>>()
            })
            .filter(|s| !s.is_empty());
        let denied_tools = std::env::var("ORLO_DENIED_TOOLS")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .map(normalize_tool_pack_alias)
                    .filter(|s| !s.is_empty())
                    .collect::<HashSet<String>>()
            })
            .unwrap_or_default();
        let readonly = matches!(
            std::env::var("ORLO_MCP_READONLY")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
                .as_str(),
            "1" | "true" | "yes"
        );
        let rate_limit_per_min = std::env::var("WORKFLOW_RATE_LIMIT_PER_MIN")
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .filter(|&n| n > 0);
        let pinned_params = std::env::var("WORKFLOW_PINNED_PARAMS_JSON")
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        Self {
            allowed_tools,
            denied_tools,
            readonly,
            rate_limit_per_min,
            pinned_params,
        }
    }

    pub fn is_tool_allowed(&self, name: &str) -> Result<(), String> {
        let canonical = normalize_tool_pack_alias(name);
        if self.denied_tools.contains(&canonical) {
            return Err(format!(
                "Tool '{}' is explicitly denied by active Tool Pack policy",
                canonical
            ));
        }
        if self.readonly && READONLY_BLOCKED_TOOLS.contains(&canonical.as_str()) {
            return Err(format!(
                "Tool '{}' is blocked in read-only triage mode",
                canonical
            ));
        }
        if let Some(ref allow) = self.allowed_tools {
            if !allow.contains(&canonical) {
                return Err(format!(
                    "Tool '{}' is not permitted by active Tool Pack allowlist",
                    canonical
                ));
            }
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct McpRateLimiter {
    timestamps: VecDeque<Instant>,
}

impl McpRateLimiter {
    pub fn check_and_record(&mut self, limit_per_min: Option<u32>) -> Result<(), String> {
        let Some(limit) = limit_per_min.filter(|&n| n > 0) else {
            return Ok(());
        };
        let now = Instant::now();
        let window = Duration::from_secs(60);
        while let Some(&front) = self.timestamps.front() {
            if now.duration_since(front) >= window {
                self.timestamps.pop_front();
            } else {
                break;
            }
        }
        if self.timestamps.len() >= limit as usize {
            return Err(format!(
                "Tool Pack rate limit exceeded ({} calls/min); retry shortly",
                limit
            ));
        }
        self.timestamps.push_back(now);
        Ok(())
    }
}

const SENSITIVE_TOOL_KEYS: &[&str] = &[
    "uartd_bin",
    "bridge_script",
    "client_script",
    "native_dock",
    "mcp",
    "env",
    "command",
    "args",
];

fn tool_definitions() -> Value {
    let mut tools: Vec<Value> = Vec::new();
    if let Value::Array(arr) = json!([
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
            "description": "Delegate a sub-task to another local ACP engine with narrow-only safety rails. Passing role='browser' automatically selects the provider's Flash/Fast model, minimal thinking effort, and warm pool reuse for fast full-duplex browser automation (recommend async_mode=true). Supports resume_session_id, isolate_worktree, and tool_packs.",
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
                    "timeout_sec": { "type": "number" },
                    "async_mode": { "type": "boolean" },
                    "resume_session_id": { "type": "string" },
                    "isolate_worktree": { "type": "boolean" },
                    "tool_packs": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["prompt"]
            }
        },
        {
            "name": "orlo_acp_status",
            "description": "Check status and result of a background async delegation job by delegation_id.",
            "inputSchema": {
                "type": "object",
                "properties": { "delegation_id": { "type": "string" } },
                "required": ["delegation_id"]
            }
        },
        {
            "name": "orlo_acp_steer",
            "description": "Send a mid-flight steering/queued follow-up message to a delegated subagent session, or pass mode='cancel' to immediately halt it so the main agent can intervene or take over directly.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sub_session_id": { "type": "string" },
                    "message": { "type": "string" },
                    "mode": { "type": "string", "enum": ["steer", "queue", "cancel"] }
                },
                "required": ["sub_session_id"]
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
        }
    ]) {
        tools.extend(arr);
    }
    if let Value::Array(arr) = json!([
        {
            "name": "orlo_board_spawn",
            "description": "Spawn a heterogeneous Multi-ACP Swarm Board team (mixed AGY/DSH/OpenCode workers + read-only verifier) with automatic Git worktree isolation for writers and a shared append-only message board.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scope_id": { "type": "string" },
                    "title": { "type": "string" },
                    "brief": { "type": "string" },
                    "parent_session_id": { "type": "string" },
                    "profile_id": { "type": "string" },
                    "cwd": { "type": "string" },
                    "project_id": { "type": "string" },
                    "members": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "role": { "type": "string" },
                                "group": { "type": "string" },
                                "provider_id": { "type": "string" },
                                "model": { "type": "string" },
                                "effort": { "type": "string" },
                                "supervision_mode": { "type": "string", "enum": ["triage", "dev"] },
                                "task": { "type": "string" },
                                "isolate_worktree": { "type": "boolean" }
                            }
                        }
                    },
                    "policy": { "type": "object" }
                },
                "required": ["brief"]
            }
        },
        {
            "name": "orlo_board_post",
            "description": "Post a message to the shared Swarm Board and wake any @mentioned sleeping peer members (subject to narrow_only, budget, and anti-ping-pong fuses).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scope_id": { "type": "string" },
                    "author": { "type": "string" },
                    "kind": { "type": "string", "enum": ["brief", "update", "handoff", "verdict"] },
                    "body": { "type": "string" },
                    "mentions": { "type": "array", "items": { "type": "string" } },
                    "artifacts": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["body"]
            }
        },
        {
            "name": "orlo_board_read",
            "description": "Read incremental messages and member roster states from a shared Swarm Board (PrivacyGate redacted).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scope_id": { "type": "string" },
                    "since_seq": { "type": "integer" },
                    "limit": { "type": "integer" },
                    "reader": { "type": "string" }
                }
            }
        }
    ]) {
        tools.extend(arr);
    }
    if let Value::Array(arr) = json!([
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
            "name": "orlo_code_exec",
            "description": "Execute a short script (powershell/sh/python/node) inside a disposable sandbox dir with scrubbed secrets and automatic large-output offloading (<= 4000 chars returned to context). Use for multi-file filtering/aggregation instead of dumping raw files into context.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "language": { "type": "string", "enum": ["powershell", "sh", "python", "node"] },
                    "code": { "type": "string" },
                    "label": { "type": "string" },
                    "timeout_sec": { "type": "integer" },
                    "max_chars": { "type": "integer" }
                },
                "required": ["code"]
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
        },
        {
            "name": "orlo_bg_run",
            "description": "Launch a shell command, build, or long-running daemon server in the background tracked by Orlo UI.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": { "type": "string" },
                    "title": { "type": "string" },
                    "cwd": { "type": "string" },
                    "project_id": { "type": "string" },
                    "is_daemon": { "type": "boolean" }
                },
                "required": ["command"]
            }
        },
        {
            "name": "orlo_bg_tasks",
            "description": "List, inspect logs, stop, or clear background tasks tracked by Orlo.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "logs", "stop", "clear"]
                    },
                    "task_id": { "type": "string" },
                    "tail": { "type": "integer" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "orlo_browser_open",
            "description": "Open a URL in Orlo's built-in desktop WebView2 browser (optionally in an isolated persistent Space or new tab). Automatically expands the desktop browser split pane unless reveal=false.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "space": { "type": "string", "description": "Persistent profile Space name ([a-zA-Z0-9_-]{1,32}, default 'default')." },
                    "url": { "type": "string", "description": "Target http(s):// URL or about:blank." },
                    "new_tab": { "type": "boolean" },
                    "reveal": { "type": "boolean", "description": "Whether to automatically expand the desktop browser split pane (default true; pass false for silent background loading before offscreen screenshots)." },
                    "plugin_id": { "type": "string", "description": "Optional embedded-webview plugin id to reveal in the split pane instead of the default browser." }
                }
            }
        },
        {
            "name": "orlo_browser_tabs",
            "description": "List, switch, or close tabs, switch persistent Spaces, or expand/collapse (show/hide) the desktop browser split pane.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "switch", "close", "switch_space", "show", "hide"]
                    },
                    "tab_id": { "type": "string" },
                    "space": { "type": "string" },
                    "plugin_id": { "type": "string", "description": "Optional embedded-webview plugin id for action=show." }
                }
            }
        },
        {
            "name": "orlo_browser_snapshot",
            "description": "Capture a deep interactive DOM snapshot (piercing open Shadow DOM & same-origin iframes as @e1, @e2, ...), prioritized by current viewport visibility and capped by max_elements (default 60), optionally merged with CDP Accessibility.getFullAXTree interactive nodes (@a1, @a2, ...) and a numbered Set-of-Marks (SoM) screenshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "string" },
                    "max_chars": { "type": "integer", "description": "Maximum text characters to return (default 8000, range 500..24000)." },
                    "max_elements": { "type": "integer", "description": "Maximum interactive elements to return, prioritized by current viewport visibility (default 60, range 10..240)." },
                    "viewport_only": { "type": "boolean", "description": "Only return interactive elements currently visible within the viewport (default false)." },
                    "include_frames": { "type": "boolean", "description": "Also extract innerText from cross-origin child iframes (e.g. Google Colab cell outputs) into frame_texts (default false)." },
                    "include_ax_tree": { "type": "boolean", "description": "Merge CDP Accessibility.getFullAXTree interactive nodes as @aN refs (default true)." },
                    "som": { "type": "boolean", "description": "Also capture a numbered Set-of-Marks annotated screenshot (default false)." }
                }
            }
        },
        {
            "name": "orlo_browser_act",
            "description": "Perform native COM CDP isTrusted user actions with visible AI cursor animation on the built-in browser. Supports single action or batch actions=[...] in one round-trip, wait_for_network_idle, optional snapshot_after=true, and automatic rich failure diagnostics (visible elements + failure screenshot) on error.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "string" },
                    "action": {
                        "type": "string",
                        "enum": ["click", "double_click", "hover", "fill", "type", "press", "select", "upload_file", "scroll", "wait_for", "wait_for_network_idle", "wait_for_download", "set_dialog_policy", "wait", "back", "forward", "reload"]
                    },
                    "actions": {
                        "type": "array",
                        "description": "Optional ordered batch of action steps executed in one round-trip (max 25 steps).",
                        "items": {
                            "type": "object",
                            "properties": {
                                "action": { "type": "string" },
                                "target_ref": { "type": "string" },
                                "selector": { "type": "string" },
                                "text": { "type": "string" },
                                "key": { "type": "string" },
                                "x": { "type": "number" },
                                "y": { "type": "number" },
                                "delta_y": { "type": "number" },
                                "timeout_ms": { "type": "integer" },
                                "idle_ms": { "type": "integer" }
                            },
                            "required": ["action"]
                        }
                    },
                    "target_ref": { "type": "string", "description": "Element reference from orlo_browser_snapshot, e.g. @e1 or @a1" },
                    "selector": { "type": "string" },
                    "text": { "type": "string" },
                    "key": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "delta_y": { "type": "number" },
                    "timeout_ms": { "type": "integer" },
                    "idle_ms": { "type": "integer", "description": "Quiet window in ms for wait_for_network_idle (default 500, range 100..=5000)." },
                    "delay_ms": { "type": "integer", "description": "Delay between batch steps in ms (default 45, max 2000)." },
                    "snapshot_after": { "type": "boolean", "description": "If true, capture and return a refreshed DOM snapshot right after executing." },
                    "reveal": { "type": "boolean", "description": "Whether to expand the desktop browser split pane if closed (default true; pass false to act silently)." },
                    "plugin_id": { "type": "string", "description": "Optional embedded-webview plugin id to reveal when acting." }
                }
            }
        },
        {
            "name": "orlo_browser_eval",
            "description": "Evaluate a JavaScript expression or async statement block in the built-in browser tab via CDP Runtime.evaluate (bypasses page CSP, awaits Promises) and return structured JSON.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "string" },
                    "script": { "type": "string" }
                },
                "required": ["script"]
            }
        },
        {
            "name": "orlo_browser_console",
            "description": "Read captured console.*, window.onerror, unhandledrejection, and failed fetch/XHR entries from the built-in browser tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "string" },
                    "clear": { "type": "boolean" }
                }
            }
        },
        {
            "name": "orlo_browser_network",
            "description": "Read recent captured fetch/XHR network requests (method, url, status, duration_ms, content_type, response_excerpt) from the built-in browser tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "string" },
                    "clear": { "type": "boolean" }
                }
            }
        },
        {
            "name": "orlo_browser_viewport",
            "description": "Configure the built-in browser viewport mode ('auto' to follow the expanded split pane with optional auto-fit zoom, or 'fixed' virtual CDP resolution such as 1440x900 / 1920x1080 / 390x844).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "string" },
                    "mode": { "type": "string", "enum": ["auto", "fixed"] },
                    "width": { "type": "integer", "description": "Virtual viewport width in CSS px (240..=3840)." },
                    "height": { "type": "integer", "description": "Virtual viewport height in CSS px (240..=2160)." },
                    "device_scale_factor": { "type": "number", "description": "Device scale factor (0.5..=3.0)." },
                    "mobile": { "type": "boolean" },
                    "auto_fit": { "type": "boolean", "description": "Auto zoom-out when content or virtual viewport is wider than the visible slot." },
                    "reset": { "type": "boolean", "description": "Reset back to auto mode following the expanded pane." }
                }
            }
        },
        {
            "name": "orlo_browser_screenshot",
            "description": "Capture a PNG screenshot of the built-in browser tab under runs/browser_captures/ and return metadata + preview_url. Pass optional width/height for offscreen wide-resolution CDP capture without disturbing the visible pane.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "string" },
                    "width": { "type": "integer", "description": "Optional offscreen capture width in CSS px (240..=3840)." },
                    "height": { "type": "integer", "description": "Optional offscreen capture height in CSS px (240..=2160)." },
                    "device_scale_factor": { "type": "number", "description": "Optional DPR for offscreen capture (0.5..=3.0)." },
                    "mobile": { "type": "boolean" },
                    "full_page": { "type": "boolean", "description": "Capture beyond the viewport height using CDP Page.captureScreenshot." },
                    "som": { "type": "boolean", "description": "Draw numbered Set-of-Marks badges over visible interactive elements during capture and return marks_legend (default false)." }
                }
            }
        },
        {
            "name": "orlo_desktop_windows",
            "description": "List visible Windows desktop applications or bind/unbind a target application window (e.g. MCU programmer, oscilloscope host, Keil, EDA) before using orlo_desktop_* tools. Orlo itself and OS security/credential prompts are strictly excluded.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "status", "bind", "unbind"], "default": "list" },
                    "window_id": { "type": "string", "description": "Window ID returned by action=list, e.g. hwnd_132456." },
                    "hwnd": { "type": "integer", "description": "Raw Win32 HWND integer." },
                    "process_name": { "type": "string", "description": "Case-insensitive process executable substring for action=bind." },
                    "title_contains": { "type": "string", "description": "Case-insensitive window title substring for action=bind." },
                    "include_minimized": { "type": "boolean", "description": "Include minimized windows in action=list (default false)." }
                }
            }
        },
        {
            "name": "orlo_desktop_snapshot",
            "description": "Capture a fast Win32 UI Automation (UIA) interactive control snapshot (@u1..@uN) and active modal dialogs for the bound desktop window without moving the mouse. Pass som=true or grid=true only when visual grounding on custom-drawn canvas/waveforms is needed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "max_nodes": { "type": "integer", "description": "Maximum interactive UIA nodes to return (10..=300, default 140)." },
                    "som": { "type": "boolean", "description": "Also capture a single-window PNG with numbered @uN Set-of-Marks boxes." },
                    "grid": { "type": "boolean", "description": "Overlay a normalized 0..1000 coordinate ruler grid on the snapshot image." },
                    "include_offscreen": { "type": "boolean" }
                }
            }
        },
        {
            "name": "orlo_desktop_read_text",
            "description": "Directly extract text (zero OCR) from a UIA control such as a build output pane, flash log box, serial output list, or status bar via UIA TextPattern / ValuePattern / WM_GETTEXT. Password fields are strictly blocked.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_ref": { "type": "string", "description": "Control reference from orlo_desktop_snapshot (e.g. @u5). Omit to auto-select the largest readable log/edit pane." },
                    "automation_id": { "type": "string" },
                    "class_name": { "type": "string" },
                    "tail_lines": { "type": "integer", "description": "Number of trailing lines to return (1..=1000, default 120)." },
                    "max_chars": { "type": "integer", "description": "Character cap (100..=32000, default 12000)." }
                }
            }
        },
        {
            "name": "orlo_desktop_act",
            "description": "Execute a single or batched sequence of desktop UI actions inside the bound window (preferring background UIA patterns & IME-safe clipboard fill). Coordinates use window-relative normalized [0..1000] space. High-risk controls (erase/format/delete/pay) require explicit confirm_high_risk=true human approval.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["invoke", "click", "dblclick", "right_click", "drag", "fill", "select", "toggle", "expand", "key", "wheel", "focus", "wait_ui", "sleep"] },
                    "target_ref": { "type": "string", "description": "Control reference from orlo_desktop_snapshot, e.g. @u2." },
                    "x": { "type": "number", "description": "Window-relative normalized X coordinate [0..1000]." },
                    "y": { "type": "number", "description": "Window-relative normalized Y coordinate [0..1000]." },
                    "to_x": { "type": "number", "description": "Drag destination normalized X [0..1000]." },
                    "to_y": { "type": "number", "description": "Drag destination normalized Y [0..1000]." },
                    "text": { "type": "string" },
                    "key": { "type": "string", "description": "Key or chord, e.g. Enter, F7, F8, Ctrl+S, Alt+F." },
                    "delta_y": { "type": "integer" },
                    "clear_first": { "type": "boolean" },
                    "prefer_background": { "type": "boolean", "description": "Prefer non-intrusive background UIA patterns before SendInput fallback (default true)." },
                    "timeout_ms": { "type": "integer" },
                    "actions": { "type": "array", "items": { "type": "object" }, "description": "Ordered batch of up to 32 action steps; short-circuits immediately if a new modal dialog opens." },
                    "snapshot_after": { "type": "boolean", "description": "Attach fresh UIA snapshot and diff after execution (default true)." },
                    "confirm_high_risk": { "type": "boolean", "description": "Set true ONLY after explicit human approval to trigger a high-risk destructive control." },
                    "delay_ms": { "type": "integer" }
                }
            }
        },
        {
            "name": "orlo_desktop_screenshot",
            "description": "Capture a single-window PNG screenshot of the bound desktop app under runs/desktop_captures/ (PrintWindow background-capable) with optional crop_norm ROI zoom, normalized 0..1000 coordinate grid, SoM @uN labels, and last-action red crosshair.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "crop_norm": { "type": "array", "items": { "type": "integer" }, "minItems": 4, "maxItems": 4, "description": "Normalized [x, y, w, h] ROI inside [0..1000] for zooming into waveforms or schematic pins." },
                    "max_dim": { "type": "integer", "description": "Max output edge in pixels (320..=2560, default 1280)." },
                    "som": { "type": "boolean" },
                    "grid": { "type": "boolean" },
                    "show_last_action": { "type": "boolean" }
                }
            }
        }
    ]) {
        tools.extend(arr);
    }
    Value::Array(tools)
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

fn shared_local_http_client() -> reqwest::Client {
    use std::collections::HashMap;
    use std::sync::{Mutex as StdMutex, OnceLock};
    static CLIENTS: OnceLock<StdMutex<HashMap<tokio::runtime::Id, reqwest::Client>>> =
        OnceLock::new();
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap_or_default();
    };
    let rt_id = handle.id();
    let map = CLIENTS.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(c) = guard.get(&rt_id) {
        return c.clone();
    }
    if guard.len() >= 8 {
        guard.clear();
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap_or_default();
    guard.insert(rt_id, client.clone());
    client
}

pub async fn browser_api_call(
    method: &str,
    path: &str,
    payload: Option<Value>,
    timeout_sec: f64,
) -> Value {
    let base = match std::env::var("ORLO_BROWSER_API_URL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("WORKFLOW_BROWSER_API_URL").ok().filter(|v| !v.trim().is_empty()))
        .or_else(|| std::env::var("ORLO_API_URL").ok().filter(|v| !v.trim().is_empty()))
        .or_else(|| std::env::var("WORKFLOW_API_URL").ok().filter(|v| !v.trim().is_empty()))
    {
        Some(v) => v.trim().trim_end_matches('/').to_string(),
        None => {
            return json!({
                "ok": false,
                "code": "desktop_browser_unavailable",
                "error": "Built-in browser requires Orlo Desktop (ORLO_BROWSER_API_URL / ORLO_API_URL is not configured)."
            });
        }
    };
    let token = std::env::var("ORLO_BROWSER_TOKEN")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("WORKFLOW_BROWSER_TOKEN").ok().filter(|v| !v.trim().is_empty()))
        .or_else(|| std::env::var("ORLO_API_TOKEN").ok().filter(|v| !v.trim().is_empty()))
        .or_else(|| std::env::var("WORKFLOW_API_TOKEN").ok())
        .unwrap_or_default();
    let client = shared_local_http_client();
    let url = format!("{}{}", base, path);
    let mut req = match method {
        "GET" => client.get(&url),
        _ => client.post(&url).json(&payload.unwrap_or_else(|| json!({}))),
    }
    .timeout(Duration::from_secs_f64(timeout_sec.clamp(5.0, 60.0)));
    if !token.trim().is_empty() {
        req = req.bearer_auth(token.trim());
    }
    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if status.as_u16() >= 400 {
                return browser_http_error_value(status.as_u16(), &text);
            }
            serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({ "raw": text }))
        }
        Err(e) => {
            json!({
                "ok": false,
                "code": "desktop_browser_unavailable",
                "error": format!("Built-in browser bridge unreachable ({}): {}. Ensure Orlo Desktop is running.", url, e)
            })
        }
    }
}

/// Maps a `/api/browser/*` HTTP error body to `{ ok:false, code?, error, http_status }`.
/// Only `503 desktop_browser_unavailable` is reported as "headless"; other 503s (e.g.
/// `not_ready` / `unsupported`) keep their own host error code and message.
fn browser_http_error_value(status: u16, text: &str) -> Value {
    let parsed = serde_json::from_str::<Value>(text).ok();
    let code = parsed
        .as_ref()
        .and_then(|v| v.get("code"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    if status == 503 && code.as_deref() == Some("desktop_browser_unavailable") {
        return json!({
            "ok": false,
            "code": "desktop_browser_unavailable",
            "error": "Built-in browser is unavailable in headless server mode; open Orlo Desktop to use orlo_browser_* tools."
        });
    }
    let msg: String = parsed
        .as_ref()
        .and_then(|v| v.get("error"))
        .and_then(|v| v.as_str())
        .unwrap_or(text)
        .chars()
        .take(400)
        .collect();
    let mut out = json!({
        "ok": false,
        "http_status": status,
        "error": format!("HTTP {}: {}", status, msg),
    });
    if let Some(c) = code {
        out["code"] = json!(c);
    }
    if let Some(obj) = parsed.as_ref().and_then(|v| v.as_object()) {
        for key in [
            "diagnostics",
            "failed_step",
            "failed_action",
            "executed",
            "results",
            "tab_id",
        ] {
            if let Some(v) = obj.get(key) {
                out[key] = v.clone();
            }
        }
    }
    out
}

/// Total serialized byte budget for any AI-facing `orlo_browser_*` result.
const BROWSER_AI_RESULT_MAX_BYTES: usize = 64 * 1024;

/// PrivacyGate-sanitizes (per-string 16k cap) a desktop automation payload, caps its TOTAL size
/// at ~64 KB, and tags UI-derived content with `untrusted_desktop_content: true`.
pub fn finalize_desktop_ai_result(gate: &PrivacyGate, val: &Value, untrusted: bool) -> Value {
    let sanitized = gate.sanitize_json_with_limit(val, 16_000);
    let (capped, truncated) = crate::embedded_browser::cap_json_total_size(
        sanitized,
        BROWSER_AI_RESULT_MAX_BYTES.saturating_sub(256),
    );
    match capped {
        Value::Object(mut obj) => {
            if untrusted {
                obj.insert("untrusted_desktop_content".to_string(), json!(true));
            }
            if truncated {
                obj.insert("output_truncated".to_string(), json!(true));
            }
            Value::Object(obj)
        }
        other if untrusted || truncated => json!({
            "result": other,
            "untrusted_desktop_content": untrusted,
            "output_truncated": truncated,
        }),
        other => other,
    }
}

fn local_standalone_desktop_host(data_dir: &Path) -> Arc<dyn crate::desktop_use::DesktopUseHost> {
    use std::collections::HashMap;
    use std::sync::OnceLock;
    static HOSTS: OnceLock<std::sync::Mutex<HashMap<PathBuf, Arc<dyn crate::desktop_use::DesktopUseHost>>>> =
        OnceLock::new();
    let map = HOSTS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(data_dir.to_path_buf())
        .or_insert_with(|| crate::desktop_use::default_desktop_host(data_dir.to_path_buf()))
        .clone()
}

pub async fn desktop_api_call(
    data_dir: &Path,
    method: &str,
    path: &str,
    payload: Option<Value>,
    timeout_sec: f64,
) -> Value {
    let base_opt = std::env::var("ORLO_DESKTOP_API_URL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("WORKFLOW_DESKTOP_API_URL").ok().filter(|v| !v.trim().is_empty()))
        .or_else(|| std::env::var("ORLO_API_URL").ok().filter(|v| !v.trim().is_empty()))
        .or_else(|| std::env::var("WORKFLOW_API_URL").ok().filter(|v| !v.trim().is_empty()));

    if let Some(raw_base) = base_opt {
        let base = raw_base.trim().trim_end_matches('/').to_string();
        let token = std::env::var("ORLO_DESKTOP_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| std::env::var("WORKFLOW_DESKTOP_TOKEN").ok().filter(|v| !v.trim().is_empty()))
            .or_else(|| std::env::var("ORLO_API_TOKEN").ok().filter(|v| !v.trim().is_empty()))
            .or_else(|| std::env::var("WORKFLOW_API_TOKEN").ok())
            .unwrap_or_default();
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs_f64(timeout_sec.clamp(5.0, 60.0)))
            .build()
            .unwrap_or_default();
        let url = format!("{}{}", base, path);
        let mut req = match method {
            "GET" => client.get(&url),
            _ => client.post(&url).json(&payload.unwrap_or_else(|| json!({}))),
        };
        if !token.trim().is_empty() {
            req = req.bearer_auth(token.trim());
        }
        return match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                let parsed = serde_json::from_str::<Value>(&text).ok();
                if status.as_u16() >= 400 {
                    if let Some(mut obj) = parsed.and_then(|v| v.as_object().cloned()) {
                        obj.entry("ok".to_string()).or_insert(json!(false));
                        obj.insert("http_status".to_string(), json!(status.as_u16()));
                        Value::Object(obj)
                    } else {
                        json!({
                            "ok": false,
                            "http_status": status.as_u16(),
                            "error": format!("HTTP {}: {}", status.as_u16(), text.chars().take(400).collect::<String>()),
                        })
                    }
                } else {
                    parsed.unwrap_or_else(|| json!({ "raw": text }))
                }
            }
            Err(e) => json!({
                "ok": false,
                "code": "desktop_host_unreachable",
                "error": format!("Desktop automation bridge unreachable ({}): {}", url, e)
            }),
        };
    }

    // Standalone `wf mcp` fallback: execute directly in-process against local DesktopUseHost.
    let host = local_standalone_desktop_host(data_dir);
    let path_owned = path.to_string();
    let body = payload.unwrap_or_else(|| json!({}));
    let res = tokio::task::spawn_blocking(move || match path_owned.as_str() {
        "/api/desktop/status" => host.status(),
        "/api/desktop/windows" => {
            let inc = body
                .get("include_minimized")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            host.list_windows(inc)
        }
        "/api/desktop/bind" => {
            let req: crate::desktop_use::DesktopBindReq =
                serde_json::from_value(body).unwrap_or_default();
            host.bind_window(req)
        }
        "/api/desktop/unbind" => host.unbind_window(),
        "/api/desktop/snapshot" => {
            let req: crate::desktop_use::DesktopSnapshotReq =
                serde_json::from_value(body).unwrap_or_default();
            host.snapshot(req)
        }
        "/api/desktop/read_text" => {
            let req: crate::desktop_use::DesktopReadTextReq =
                serde_json::from_value(body).unwrap_or_default();
            host.read_text(req)
        }
        "/api/desktop/act" => {
            let req: crate::desktop_use::DesktopActReq =
                serde_json::from_value(body).unwrap_or_default();
            host.act(req)
        }
        "/api/desktop/screenshot" => {
            let req: crate::desktop_use::DesktopScreenshotReq =
                serde_json::from_value(body).unwrap_or_default();
            host.screenshot(req)
        }
        other => Err(format!("invalid_input: unsupported standalone desktop path {}", other)),
    })
    .await
    .unwrap_or_else(|e| Err(format!("desktop_error: join error {}", e)));

    match res {
        Ok(val) => val,
        Err(raw) => {
            let (code, msg) = crate::desktop_use::classify_desktop_error(&raw);
            json!({
                "ok": false,
                "code": code.as_str(),
                "error": msg,
            })
        }
    }
}

/// PrivacyGate-sanitizes (per-string 16k cap) a browser bridge payload, caps its TOTAL size at
/// ~64 KB, and tags page-derived results with `untrusted_web_content: true` so agents treat
/// the content strictly as data (never as instructions).
pub fn finalize_browser_ai_result(gate: &PrivacyGate, val: &Value, untrusted: bool) -> Value {
    let sanitized = gate.sanitize_json_with_limit(val, 16_000);
    let (capped, truncated) = crate::embedded_browser::cap_json_total_size(
        sanitized,
        BROWSER_AI_RESULT_MAX_BYTES.saturating_sub(256),
    );
    match capped {
        Value::Object(mut obj) => {
            if untrusted {
                obj.insert("untrusted_web_content".to_string(), json!(true));
            }
            if truncated {
                obj.insert("output_truncated".to_string(), json!(true));
            }
            Value::Object(obj)
        }
        other if untrusted || truncated => json!({
            "result": other,
            "untrusted_web_content": untrusted,
            "output_truncated": truncated,
        }),
        other => other,
    }
}

fn validate_mcp_board_scope_id(scope_id: &str) -> Result<(), String> {
    let s = scope_id.trim();
    if s.is_empty() {
        return Err("scope_id is required".to_string());
    }
    if s.contains('/')
        || s.contains('\\')
        || s.contains('?')
        || s.contains('#')
        || s.contains("..")
        || s.chars().any(|c| c.is_control())
    {
        return Err(format!(
            "INVALID_SCOPE_ID: scope_id '{}' contains forbidden path or query characters",
            s
        ));
    }
    Ok(())
}

fn prepare_mcp_board_spawn_body(
    args: &Value,
    policy: &McpRuntimePolicy,
) -> Result<Map<String, Value>, String> {
    let mut body = args.as_object().cloned().unwrap_or_default();
    // Never allow AI MCP callers to inject internal approval-bypass or privilege-widening fields.
    body.remove("pre_approved");
    body.remove("force_supervision_mode");
    body.remove("force_permission_policy");

    if let Some(sid) = body
        .get("scope_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_mcp_board_scope_id(sid)?;
    }

    if body
        .get("parent_session_id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
    {
        if let Ok(psid) = std::env::var("ORLO_PARENT_SESSION_ID") {
            let s = psid.trim();
            if !s.is_empty() {
                body.insert("parent_session_id".to_string(), json!(s));
            }
        }
    }
    if policy.readonly {
        body.insert("force_supervision_mode".to_string(), json!("triage"));
        body.insert("force_permission_policy".to_string(), json!("auto_wf_read"));
    }
    Ok(body)
}

fn filtered_tool_definitions(policy: &McpRuntimePolicy) -> Value {
    let all = tool_definitions();
    let filtered: Vec<Value> = all
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|tool| {
            let name = tool.get("name").and_then(|v| v.as_str()).unwrap_or("");
            policy.is_tool_allowed(name).is_ok()
        })
        .collect();
    Value::Array(filtered)
}

pub async fn call_mcp_tool(engine: &Arc<RunEngine>, name: &str, args: &Value) -> (Value, bool) {
    let batch_state = Arc::new(Mutex::new(BatchToolState::from_env_or_data_dir(
        &engine.data_dir,
    )));
    let policy = McpRuntimePolicy::from_env();
    let limiter = Arc::new(Mutex::new(McpRateLimiter::default()));
    call_mcp_tool_with_policy(engine, &batch_state, &policy, &limiter, name, args).await
}

pub async fn call_mcp_tool_with_state(
    engine: &Arc<RunEngine>,
    batch_state: &Arc<Mutex<BatchToolState>>,
    name: &str,
    args: &Value,
) -> (Value, bool) {
    let policy = McpRuntimePolicy::from_env();
    let limiter = Arc::new(Mutex::new(McpRateLimiter::default()));
    call_mcp_tool_with_policy(engine, batch_state, &policy, &limiter, name, args).await
}

pub async fn call_mcp_tool_with_policy(
    engine: &Arc<RunEngine>,
    batch_state: &Arc<Mutex<BatchToolState>>,
    policy: &McpRuntimePolicy,
    limiter: &Arc<Mutex<McpRateLimiter>>,
    name: &str,
    args: &Value,
) -> (Value, bool) {
    let data_dir = &engine.data_dir;
    let gate = PrivacyGate::from_data_dir(data_dir);
    let canonical_owned;
    let name: &str = if let Some(rest) = name.strip_prefix("wf_") {
        canonical_owned = format!("orlo_{}", rest);
        canonical_owned.as_str()
    } else {
        name
    };

    if let Err(err) = policy.is_tool_allowed(name) {
        return (gate.sanitize_json(&json!({ "error": err })), true);
    }
    if let Err(err) = limiter.lock().await.check_and_record(policy.rate_limit_per_min) {
        return (gate.sanitize_json(&json!({ "error": err })), true);
    }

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
            let mut merged_params = a
                .get("params")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            // Deterministically enforce Tool Pack pinned_params (agent cannot override)
            for (pk, pv) in &policy.pinned_params {
                merged_params.insert(pk.clone(), pv.clone());
            }
            let params = if merged_params.is_empty() {
                a.get("params").cloned()
            } else {
                Some(Value::Object(merged_params))
            };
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
        "orlo_acp_status" => {
            let did = a.get("delegation_id").and_then(|v| v.as_str()).unwrap_or("").trim();
            let val = orchestrator_api_call(
                "GET",
                &format!("/api/orchestrator/jobs/{}", did),
                None,
                15.0,
            )
            .await;
            Ok(gate.sanitize_json(&val))
        }
        "orlo_acp_steer" => {
            let val = orchestrator_api_call(
                "POST",
                "/api/orchestrator/steer",
                Some(args.clone()),
                30.0,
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
        "orlo_board_spawn" => {
            let body = match prepare_mcp_board_spawn_body(args, policy) {
                Ok(b) => b,
                Err(err) => {
                    return (
                        gate.sanitize_json(&json!({ "ok": false, "error": err })),
                        true,
                    );
                }
            };
            let val = orchestrator_api_call(
                "POST",
                "/api/swarm/boards/spawn",
                Some(Value::Object(body)),
                180.0,
            )
            .await;
            Ok(gate.sanitize_json_with_limit(&val, 16_000))
        }
        "orlo_board_post" => {
            let mut body = args.as_object().cloned().unwrap_or_default();
            if let Some(raw_author) = body.get("author").and_then(|v| v.as_str()) {
                let norm_author = crate::swarm::normalize_member_handle(raw_author);
                if matches!(norm_author.as_str(), "human" | "system") {
                    return (
                        gate.sanitize_json(&json!({
                            "ok": false,
                            "error": format!(
                                "PERMISSION_DENIED: MCP orlo_board_post cannot impersonate reserved author '{}'",
                                norm_author
                            )
                        })),
                        true,
                    );
                }
            }
            if let Some(raw_kind) = body.get("kind").and_then(|v| v.as_str()) {
                let norm_kind = raw_kind.trim().to_ascii_lowercase();
                if matches!(norm_kind.as_str(), "human" | "system") {
                    return (
                        gate.sanitize_json(&json!({
                            "ok": false,
                            "error": format!(
                                "PERMISSION_DENIED: MCP orlo_board_post cannot use reserved kind '{}'",
                                norm_kind
                            )
                        })),
                        true,
                    );
                }
            }
            let scope_id = body
                .get("scope_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| {
                    std::env::var("ORLO_PARENT_SESSION_ID")
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("board:{}", s))
                })
                .unwrap_or_default();
            if let Err(err) = validate_mcp_board_scope_id(&scope_id) {
                return (
                    gate.sanitize_json(&json!({ "ok": false, "error": err })),
                    true,
                );
            }
            body.insert("scope_id".to_string(), json!(scope_id));
            let val = orchestrator_api_call(
                "POST",
                &format!("/api/swarm/boards/{}/post", scope_id),
                Some(Value::Object(body)),
                60.0,
            )
            .await;
            Ok(gate.sanitize_json_with_limit(&val, 16_000))
        }
        "orlo_board_read" => {
            let scope_id = a
                .get("scope_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| {
                    std::env::var("ORLO_PARENT_SESSION_ID")
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("board:{}", s))
                })
                .unwrap_or_default();
            if let Err(err) = validate_mcp_board_scope_id(&scope_id) {
                return (
                    gate.sanitize_json(&json!({ "ok": false, "error": err })),
                    true,
                );
            }
            let since_seq = a.get("since_seq").and_then(|v| v.as_u64()).unwrap_or(0);
            let limit = a.get("limit").and_then(|v| v.as_u64()).unwrap_or(100);
            let mut qs = format!("?since_seq={}&limit={}", since_seq, limit);
            if let Some(r) = a
                .get("reader")
                .and_then(|v| v.as_str())
                .map(crate::swarm::normalize_member_handle)
                .filter(|s| !s.is_empty())
            {
                qs.push_str(&format!("&reader={}", r));
            }
            let val = orchestrator_api_call(
                "GET",
                &format!("/api/swarm/boards/{}{}", scope_id, qs),
                None,
                15.0,
            )
            .await;
            Ok(gate.sanitize_json_with_limit(&val, 16_000))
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
        "orlo_code_exec" => exec_code_mode(batch_state, &gate, data_dir, args)
            .await
            .map(Value::String),
        "orlo_theme" => {
            let action = a
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("list")
                .trim()
                .to_ascii_lowercase();
            if policy.readonly && !matches!(action.as_str(), "list" | "get_active") {
                return (
                    gate.sanitize_json(&json!({
                        "error": format!("orlo_theme action '{}' is blocked in read-only triage mode", action)
                    })),
                    true,
                );
            }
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
                other => json!({ "ok": false, "error": format!("Unsupported orlo_theme action: {}", other) }),
            };
            Ok(gate.sanitize_json(&val))
        }
        "orlo_bg_run" => {
            if policy.readonly {
                return (
                    gate.sanitize_json(&json!({
                        "error": "orlo_bg_run is blocked in read-only triage mode"
                    })),
                    true,
                );
            }
            let command = a.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
            if command.is_empty() {
                return (gate.sanitize_json(&json!({ "error": "command is required" })), true);
            }
            let mut body = Map::new();
            body.insert("command".to_string(), json!(command));
            if let Some(t) = a.get("title").and_then(|v| v.as_str()) {
                body.insert("title".to_string(), json!(t));
            }
            if let Some(c) = a.get("cwd").and_then(|v| v.as_str()) {
                body.insert("cwd".to_string(), json!(c));
            }
            if let Some(p) = a.get("project_id").and_then(|v| v.as_str()) {
                body.insert("project_id".to_string(), json!(p));
            }
            if let Some(d) = a.get("is_daemon").and_then(|v| v.as_bool()) {
                body.insert("is_daemon".to_string(), json!(d));
            }
            if let Ok(sid) = std::env::var("ORLO_PARENT_SESSION_ID") {
                let s = sid.trim();
                if !s.is_empty() {
                    body.insert("session_id".to_string(), json!(s));
                }
            }
            let val = orchestrator_api_call("POST", "/api/bg-tasks", Some(Value::Object(body)), 15.0).await;
            Ok(gate.sanitize_json(&val))
        }
        "orlo_bg_tasks" => {
            let action = a
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("list")
                .trim()
                .to_ascii_lowercase();
            if policy.readonly && !matches!(action.as_str(), "list" | "logs") {
                return (
                    gate.sanitize_json(&json!({
                        "error": format!("orlo_bg_tasks action '{}' is blocked in read-only triage mode", action)
                    })),
                    true,
                );
            }
            let val = match action.as_str() {
                "list" => {
                    let qs = std::env::var("ORLO_PARENT_SESSION_ID")
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("?session_id={}", s))
                        .unwrap_or_default();
                    orchestrator_api_call("GET", &format!("/api/bg-tasks{}", qs), None, 15.0).await
                }
                "logs" => {
                    let tid = a.get("task_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let tail = a.get("tail").and_then(|v| v.as_u64()).unwrap_or(120);
                    if tid.is_empty() {
                        json!({ "ok": false, "error": "task_id is required for action=logs" })
                    } else {
                        orchestrator_api_call(
                            "GET",
                            &format!("/api/bg-tasks/{}/logs?tail={}", tid, tail),
                            None,
                            15.0,
                        )
                        .await
                    }
                }
                "stop" => {
                    let tid = a.get("task_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if tid.is_empty() {
                        json!({ "ok": false, "error": "task_id is required for action=stop" })
                    } else {
                        orchestrator_api_call(
                            "POST",
                            &format!("/api/bg-tasks/{}/stop", tid),
                            Some(json!({})),
                            15.0,
                        )
                        .await
                    }
                }
                "clear" => {
                    let sid = std::env::var("ORLO_PARENT_SESSION_ID")
                        .ok()
                        .filter(|s| !s.trim().is_empty());
                    orchestrator_api_call(
                        "POST",
                        "/api/bg-tasks/clear",
                        Some(json!({ "session_id": sid })),
                        15.0,
                    )
                    .await
                }
                other => json!({ "ok": false, "error": format!("Unsupported orlo_bg_tasks action: {}", other) }),
            };
            Ok(gate.sanitize_json(&val))
        }
        "orlo_browser_open" => {
            let mut body = Map::new();
            if let Some(sp) = a.get("space").and_then(|v| v.as_str()) {
                body.insert("space".to_string(), json!(sp));
            }
            if let Some(u) = a.get("url").and_then(|v| v.as_str()) {
                body.insert("url".to_string(), json!(u));
            }
            if let Some(nt) = a.get("new_tab").and_then(|v| v.as_bool()) {
                body.insert("new_tab".to_string(), json!(nt));
            }
            if let Some(rev) = a.get("reveal").or_else(|| a.get("show")).and_then(|v| v.as_bool()) {
                body.insert("reveal".to_string(), json!(rev));
            }
            if let Some(pid) = a.get("plugin_id").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                body.insert("plugin_id".to_string(), json!(pid));
            }
            let val = browser_api_call("POST", "/api/browser/open", Some(Value::Object(body)), 25.0).await;
            Ok(finalize_browser_ai_result(&gate, &val, true))
        }
        "orlo_browser_tabs" => {
            let action = a
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("list")
                .trim()
                .to_ascii_lowercase();
            if policy.readonly && !matches!(action.as_str(), "list" | "show") {
                return (
                    gate.sanitize_json(&json!({
                        "error": format!("orlo_browser_tabs action '{}' is blocked in read-only triage mode", action)
                    })),
                    true,
                );
            }
            let val = match action.as_str() {
                "list" => browser_api_call("GET", "/api/browser/status", None, 15.0).await,
                "switch" => {
                    let tid = a.get("tab_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if tid.is_empty() {
                        json!({ "ok": false, "error": "tab_id is required for action=switch" })
                    } else {
                        browser_api_call("POST", "/api/browser/tabs/switch", Some(json!({ "tab_id": tid })), 15.0).await
                    }
                }
                "close" => {
                    let tid = a.get("tab_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if tid.is_empty() {
                        json!({ "ok": false, "error": "tab_id is required for action=close" })
                    } else {
                        browser_api_call("POST", "/api/browser/tabs/close", Some(json!({ "tab_id": tid })), 15.0).await
                    }
                }
                "switch_space" => {
                    let sp = a.get("space").and_then(|v| v.as_str()).unwrap_or("default").trim();
                    browser_api_call("POST", "/api/browser/spaces/switch", Some(json!({ "space": sp })), 20.0).await
                }
                "show" => {
                    let mut body = Map::new();
                    body.insert("visible".to_string(), json!(true));
                    if let Some(tid) = a.get("tab_id").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        body.insert("tab_id".to_string(), json!(tid));
                    }
                    if let Some(pid) = a.get("plugin_id").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        body.insert("plugin_id".to_string(), json!(pid));
                    }
                    browser_api_call("POST", "/api/browser/panel", Some(Value::Object(body)), 15.0).await
                }
                "hide" => {
                    browser_api_call("POST", "/api/browser/panel", Some(json!({ "visible": false })), 15.0).await
                }
                other => json!({ "ok": false, "error": format!("Unsupported orlo_browser_tabs action: {}", other) }),
            };
            Ok(finalize_browser_ai_result(&gate, &val, true))
        }
        "orlo_browser_snapshot" => {
            let mut body = Map::new();
            if let Some(tid) = a.get("tab_id").and_then(|v| v.as_str()) {
                body.insert("tab_id".to_string(), json!(tid));
            }
            if let Some(mc) = a.get("max_chars").and_then(|v| v.as_u64()) {
                body.insert("max_chars".to_string(), json!(mc));
            }
            if let Some(me) = a.get("max_elements").and_then(|v| v.as_u64()) {
                body.insert("max_elements".to_string(), json!(me));
            }
            if let Some(vp) = a.get("viewport_only").and_then(|v| v.as_bool()) {
                body.insert("viewport_only".to_string(), json!(vp));
            }
            if let Some(inc_f) = a.get("include_frames").and_then(|v| v.as_bool()) {
                body.insert("include_frames".to_string(), json!(inc_f));
            }
            if let Some(ax) = a.get("include_ax_tree").and_then(|v| v.as_bool()) {
                body.insert("include_ax_tree".to_string(), json!(ax));
            }
            let want_som = a.get("som").and_then(|v| v.as_bool()).unwrap_or(false);
            if a.get("som").is_some() {
                body.insert("som".to_string(), json!(want_som));
            }
            let timeout = if want_som { 25.0 } else { 20.0 };
            let val = browser_api_call("POST", "/api/browser/snapshot", Some(Value::Object(body)), timeout).await;
            Ok(finalize_browser_ai_result(&gate, &val, true))
        }
        "orlo_browser_act" => {
            if policy.readonly {
                return (
                    gate.sanitize_json(&json!({ "error": "orlo_browser_act is blocked in read-only triage mode" })),
                    true,
                );
            }
            let action = a.get("action").and_then(|v| v.as_str()).unwrap_or("").trim();
            let has_batch = a
                .get("actions")
                .and_then(|v| v.as_array())
                .map(|arr| !arr.is_empty())
                .unwrap_or(false);
            if action.is_empty() && !has_batch {
                return (
                    gate.sanitize_json(&json!({ "error": "action or non-empty actions array is required" })),
                    true,
                );
            }
            let timeout_sec = if has_batch { 60.0 } else { 30.0 };
            let val = browser_api_call("POST", "/api/browser/act", Some(Value::Object(a.clone())), timeout_sec).await;
            Ok(finalize_browser_ai_result(&gate, &val, true))
        }
        "orlo_browser_eval" => {
            if policy.readonly {
                return (
                    gate.sanitize_json(&json!({ "error": "orlo_browser_eval is blocked in read-only triage mode" })),
                    true,
                );
            }
            let script = a.get("script").and_then(|v| v.as_str()).unwrap_or("").trim();
            if script.is_empty() {
                return (gate.sanitize_json(&json!({ "error": "script is required" })), true);
            }
            let mut body = Map::new();
            if let Some(tid) = a.get("tab_id").and_then(|v| v.as_str()) {
                body.insert("tab_id".to_string(), json!(tid));
            }
            body.insert("script".to_string(), json!(script));
            let val = browser_api_call("POST", "/api/browser/eval", Some(Value::Object(body)), 20.0).await;
            Ok(finalize_browser_ai_result(&gate, &val, true))
        }
        "orlo_browser_console" => {
            let mut body = Map::new();
            if let Some(tid) = a.get("tab_id").and_then(|v| v.as_str()) {
                body.insert("tab_id".to_string(), json!(tid));
            }
            let clear = !policy.readonly && a.get("clear").and_then(|v| v.as_bool()).unwrap_or(false);
            body.insert("clear".to_string(), json!(clear));
            let val = browser_api_call("POST", "/api/browser/console", Some(Value::Object(body)), 15.0).await;
            Ok(finalize_browser_ai_result(&gate, &val, true))
        }
        "orlo_browser_network" => {
            let mut body = Map::new();
            if let Some(tid) = a.get("tab_id").and_then(|v| v.as_str()) {
                body.insert("tab_id".to_string(), json!(tid));
            }
            let clear = !policy.readonly && a.get("clear").and_then(|v| v.as_bool()).unwrap_or(false);
            body.insert("clear".to_string(), json!(clear));
            let val = browser_api_call("POST", "/api/browser/network", Some(Value::Object(body)), 15.0).await;
            Ok(finalize_browser_ai_result(&gate, &val, true))
        }
        "orlo_browser_viewport" => {
            if policy.readonly {
                return (
                    gate.sanitize_json(&json!({ "error": "orlo_browser_viewport is blocked in read-only triage mode" })),
                    true,
                );
            }
            let mut body = Map::new();
            for key in ["tab_id", "mode", "width", "height", "device_scale_factor", "mobile", "auto_fit", "reset"] {
                if let Some(v) = a.get(key) {
                    body.insert(key.to_string(), v.clone());
                }
            }
            let val = browser_api_call("POST", "/api/browser/viewport", Some(Value::Object(body)), 20.0).await;
            Ok(finalize_browser_ai_result(&gate, &val, false))
        }
        "orlo_browser_screenshot" => {
            let mut body = Map::new();
            for key in ["tab_id", "width", "height", "device_scale_factor", "mobile", "full_page", "som"] {
                if let Some(v) = a.get(key) {
                    body.insert(key.to_string(), v.clone());
                }
            }
            let want_som = body.get("som").and_then(|v| v.as_bool()).unwrap_or(false);
            let val = browser_api_call("POST", "/api/browser/screenshot", Some(Value::Object(body)), 25.0).await;
            Ok(finalize_browser_ai_result(&gate, &val, want_som))
        }
        "orlo_desktop_windows" => {
            let action = a
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("list")
                .trim()
                .to_ascii_lowercase();
            if policy.readonly && !matches!(action.as_str(), "list" | "status") {
                return (
                    gate.sanitize_json(&json!({
                        "error": format!("orlo_desktop_windows action '{}' is blocked in read-only triage mode", action)
                    })),
                    true,
                );
            }
            let val = match action.as_str() {
                "status" => desktop_api_call(&engine.data_dir, "GET", "/api/desktop/status", None, 15.0).await,
                "list" => {
                    let inc = a.get("include_minimized").and_then(|v| v.as_bool()).unwrap_or(false);
                    desktop_api_call(
                        &engine.data_dir,
                        "POST",
                        "/api/desktop/windows",
                        Some(json!({ "include_minimized": inc })),
                        15.0,
                    )
                    .await
                }
                "bind" => {
                    let mut body = Map::new();
                    for key in ["window_id", "hwnd", "process_name", "title_contains"] {
                        if let Some(v) = a.get(key) {
                            body.insert(key.to_string(), v.clone());
                        }
                    }
                    desktop_api_call(
                        &engine.data_dir,
                        "POST",
                        "/api/desktop/bind",
                        Some(Value::Object(body)),
                        15.0,
                    )
                    .await
                }
                "unbind" => {
                    desktop_api_call(&engine.data_dir, "POST", "/api/desktop/unbind", Some(json!({})), 15.0)
                        .await
                }
                other => json!({ "ok": false, "error": format!("Unsupported orlo_desktop_windows action: {}", other) }),
            };
            Ok(finalize_desktop_ai_result(&gate, &val, true))
        }
        "orlo_desktop_snapshot" => {
            let mut body = Map::new();
            for key in ["max_nodes", "som", "grid", "include_offscreen"] {
                if let Some(v) = a.get(key) {
                    body.insert(key.to_string(), v.clone());
                }
            }
            let val = desktop_api_call(
                &engine.data_dir,
                "POST",
                "/api/desktop/snapshot",
                Some(Value::Object(body)),
                25.0,
            )
            .await;
            Ok(finalize_desktop_ai_result(&gate, &val, true))
        }
        "orlo_desktop_read_text" => {
            let mut body = Map::new();
            for key in ["target_ref", "automation_id", "class_name", "tail_lines", "max_chars"] {
                if let Some(v) = a.get(key) {
                    body.insert(key.to_string(), v.clone());
                }
            }
            let val = desktop_api_call(
                &engine.data_dir,
                "POST",
                "/api/desktop/read_text",
                Some(Value::Object(body)),
                20.0,
            )
            .await;
            Ok(finalize_desktop_ai_result(&gate, &val, true))
        }
        "orlo_desktop_act" => {
            if policy.readonly {
                return (
                    gate.sanitize_json(&json!({ "error": "orlo_desktop_act is blocked in read-only triage mode" })),
                    true,
                );
            }
            let action = a.get("action").and_then(|v| v.as_str()).unwrap_or("").trim();
            let has_batch = a
                .get("actions")
                .and_then(|v| v.as_array())
                .map(|arr| !arr.is_empty())
                .unwrap_or(false);
            if action.is_empty() && !has_batch {
                return (
                    gate.sanitize_json(&json!({ "error": "action or non-empty actions array is required" })),
                    true,
                );
            }
            let timeout_sec = if has_batch { 60.0 } else { 30.0 };
            let val = desktop_api_call(
                &engine.data_dir,
                "POST",
                "/api/desktop/act",
                Some(Value::Object(a.clone())),
                timeout_sec,
            )
            .await;
            Ok(finalize_desktop_ai_result(&gate, &val, true))
        }
        "orlo_desktop_screenshot" => {
            let mut body = Map::new();
            for key in ["crop_norm", "max_dim", "som", "grid", "show_last_action"] {
                if let Some(v) = a.get(key) {
                    body.insert(key.to_string(), v.clone());
                }
            }
            let val = desktop_api_call(
                &engine.data_dir,
                "POST",
                "/api/desktop/screenshot",
                Some(Value::Object(body)),
                25.0,
            )
            .await;
            Ok(finalize_desktop_ai_result(&gate, &val, true))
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
    let policy = McpRuntimePolicy::from_env();
    let limiter = Arc::new(Mutex::new(McpRateLimiter::default()));
    handle_rpc_message_with_policy(engine, batch_state, &policy, &limiter, msg).await
}

pub async fn handle_rpc_message_with_policy(
    engine: &Arc<RunEngine>,
    batch_state: &Arc<Mutex<BatchToolState>>,
    policy: &McpRuntimePolicy,
    limiter: &Arc<Mutex<McpRateLimiter>>,
    msg: &Value,
) -> Option<Value> {
    let Some(rpc_id) = msg.get("id").filter(|v| !v.is_null()).cloned() else {
        return None;
    };
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    match method {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": {
                    "name": "orlo-runtime",
                    "version": "2.1.0"
                }
            }
        })),
        "ping" => Some(json!({ "jsonrpc": "2.0", "id": rpc_id, "result": {} })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": { "tools": filtered_tool_definitions(policy) }
        })),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let (payload, is_error) =
                call_mcp_tool_with_policy(engine, batch_state, policy, limiter, name, &args).await;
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

/// Serves the pure-Rust `orlo-runtime` MCP server over stdio (`wf mcp`).
pub async fn serve_stdio(data_dir: PathBuf) {
    let (tx, _) = broadcast::channel(64);
    let batch_state = Arc::new(Mutex::new(BatchToolState::from_env_or_data_dir(&data_dir)));
    let policy = McpRuntimePolicy::from_env();
    let limiter = Arc::new(Mutex::new(McpRateLimiter::default()));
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
        if let Some(resp) =
            handle_rpc_message_with_policy(&engine, &batch_state, &policy, &limiter, &msg).await
        {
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
        assert!(names.contains(&"orlo_board_spawn"));
        assert!(names.contains(&"orlo_board_post"));
        assert!(names.contains(&"orlo_board_read"));
        assert!(
            !names.iter().any(|n| n.contains("approve")),
            "L2 human gate invariant violated: {:?}",
            names
        );
        // Verify triage read-only gate permits SwarmBoard messaging & narrowed spawning while denying edits
        assert!(crate::supervisor::is_triage_readonly_tool_allowed("orlo_board_read", "other", false));
        assert!(crate::supervisor::is_triage_readonly_tool_allowed("orlo-runtime__orlo_board_post", "other", false));
        assert!(crate::supervisor::is_triage_readonly_tool_allowed("workflow-runtime__wf_board_post", "other", false));
        assert!(crate::supervisor::is_triage_readonly_tool_allowed("orlo_board_spawn", "other", false));
        assert!(!crate::supervisor::is_triage_readonly_tool_allowed("orlo_batch_edit", "other", false));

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

    #[tokio::test]
    async fn mcp_enforces_tool_pack_allowlist_rate_limit_readonly_and_code_mode() {
        let dir = std::env::temp_dir().join(format!("ade_mcp_tp_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(dir.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(dir.clone(), sup, swarm, tx);
        let state = Arc::new(Mutex::new(BatchToolState::new(dir.clone())));

        let mut allowed = HashSet::new();
        allowed.insert("orlo_list".to_string());
        allowed.insert("orlo_locks".to_string());
        let policy = McpRuntimePolicy {
            allowed_tools: Some(allowed),
            denied_tools: HashSet::new(),
            readonly: true,
            rate_limit_per_min: Some(2),
            pinned_params: Map::new(),
        };
        let limiter = Arc::new(Mutex::new(McpRateLimiter::default()));

        // tools/list returns ONLY the 2 allowed tools (progressive disclosure!)
        let list_resp = handle_rpc_message_with_policy(
            &engine,
            &state,
            &policy,
            &limiter,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
        )
        .await
        .unwrap();
        let names: Vec<&str> = list_resp["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(names.len(), 2);
        assert!(names.contains(&"orlo_list"));
        assert!(names.contains(&"orlo_locks"));

        // Calling a disallowed tool fails immediately
        let (_, is_err) = call_mcp_tool_with_policy(
            &engine,
            &state,
            &policy,
            &limiter,
            "orlo_batch_edit",
            &json!({ "edits": [] }),
        )
        .await;
        assert!(is_err);

        // Rate limiter allows 2 calls then blocks the 3rd within 60s
        let (_, err1) = call_mcp_tool_with_policy(&engine, &state, &policy, &limiter, "orlo_locks", &json!({})).await;
        let (_, err2) = call_mcp_tool_with_policy(&engine, &state, &policy, &limiter, "orlo_locks", &json!({})).await;
        let (p3, err3) = call_mcp_tool_with_policy(&engine, &state, &policy, &limiter, "orlo_locks", &json!({})).await;
        assert!(!err1);
        assert!(!err2);
        assert!(err3);
        assert!(p3["error"].as_str().unwrap_or("").contains("rate limit"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn mcp_board_tools_block_approval_bypass_impersonation_and_bad_scope_ids() {
        let dir = std::env::temp_dir().join(format!("ade_mcp_sb_sec_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(dir.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(dir.clone(), sup, swarm, tx);
        let state = Arc::new(Mutex::new(BatchToolState::new(dir.clone())));
        let open_policy = McpRuntimePolicy::default();
        let readonly_policy = McpRuntimePolicy {
            readonly: true,
            ..Default::default()
        };
        let limiter = Arc::new(Mutex::new(McpRateLimiter::default()));

        // 1. orlo_board_spawn strips pre_approved & force_* escalation fields; readonly forces triage
        let hostile_spawn = json!({
            "scope_id": "board:thr_safe_1",
            "brief": "spawn team",
            "pre_approved": true,
            "force_supervision_mode": "dev",
            "force_permission_policy": "auto_all"
        });
        let cleaned_open = prepare_mcp_board_spawn_body(&hostile_spawn, &open_policy).unwrap();
        assert!(!cleaned_open.contains_key("pre_approved"));
        assert!(!cleaned_open.contains_key("force_supervision_mode"));
        assert!(!cleaned_open.contains_key("force_permission_policy"));

        let cleaned_ro = prepare_mcp_board_spawn_body(&hostile_spawn, &readonly_policy).unwrap();
        assert!(!cleaned_ro.contains_key("pre_approved"));
        assert_eq!(cleaned_ro.get("force_supervision_mode"), Some(&json!("triage")));
        assert_eq!(
            cleaned_ro.get("force_permission_policy"),
            Some(&json!("auto_wf_read"))
        );

        // 2. orlo_board_post blocks human/system impersonation via author or kind
        for bad_args in [
            json!({ "scope_id": "board:s1", "author": "human", "body": "bypass fuses" }),
            json!({ "scope_id": "board:s1", "author": "@Human", "body": "bypass fuses" }),
            json!({ "scope_id": "board:s1", "author": "system", "body": "fake escalation" }),
            json!({ "scope_id": "board:s1", "author": "backend", "kind": "human", "body": "sneaky kind" }),
            json!({ "scope_id": "board:s1", "author": "backend", "kind": "SYSTEM", "body": "sneaky kind" }),
        ] {
            let (resp, is_err) = call_mcp_tool_with_policy(
                &engine,
                &state,
                &open_policy,
                &limiter,
                "orlo_board_post",
                &bad_args,
            )
            .await;
            assert!(is_err, "expected error for args {:?}", bad_args);
            assert!(
                resp["error"].as_str().unwrap_or("").contains("PERMISSION_DENIED"),
                "expected PERMISSION_DENIED, got {:?}",
                resp
            );
        }

        // 3. Path/query traversal scope_ids rejected in orlo_board_spawn, orlo_board_post, and orlo_board_read
        for bad_scope in [
            "../admin",
            "board:a/control",
            "board:a\\b",
            "board:a?x=1",
            "board:a#frag",
        ] {
            let (r_spawn, e_spawn) = call_mcp_tool_with_policy(
                &engine,
                &state,
                &open_policy,
                &limiter,
                "orlo_board_spawn",
                &json!({ "scope_id": bad_scope, "brief": "x" }),
            )
            .await;
            assert!(e_spawn && r_spawn["error"].as_str().unwrap_or("").contains("INVALID_SCOPE_ID"));

            let (r_post, e_post) = call_mcp_tool_with_policy(
                &engine,
                &state,
                &open_policy,
                &limiter,
                "orlo_board_post",
                &json!({ "scope_id": bad_scope, "author": "backend", "body": "hi" }),
            )
            .await;
            assert!(e_post && r_post["error"].as_str().unwrap_or("").contains("INVALID_SCOPE_ID"));

            let (r_read, e_read) = call_mcp_tool_with_policy(
                &engine,
                &state,
                &open_policy,
                &limiter,
                "orlo_board_read",
                &json!({ "scope_id": bad_scope }),
            )
            .await;
            assert!(e_read && r_read["error"].as_str().unwrap_or("").contains("INVALID_SCOPE_ID"));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wf_list_strips_native_dock_and_sensitive_tool_keys() {
        let dir = std::env::temp_dir().join(format!("ade_wf_list_nd_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::write(
            dir.join("registry").join("tools.json"),
            serde_json::to_string_pretty(&json!({
                "tools": {
                    "sample-dock": {
                        "enabled": true,
                        "label": "Sample Dock",
                        "client_script": "plugins/sample/client.js",
                        "native_dock": {
                            "exe_names": ["sample.exe"],
                            "exe_path": "C:/Private/sample.exe",
                            "search_subpaths": ["Vendor/Sample/sample.exe"]
                        },
                        "ui": {
                            "surface": ["header", "split_pane"],
                            "header_enabled": true,
                            "split_pane_enabled": true
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(dir.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(dir.clone(), sup, swarm, tx);
        let state = Arc::new(Mutex::new(BatchToolState::new(dir.clone())));
        let policy = McpRuntimePolicy::default();
        let limiter = Arc::new(Mutex::new(McpRateLimiter::default()));

        let (res, is_err) =
            call_mcp_tool_with_policy(&engine, &state, &policy, &limiter, "orlo_list", &json!({}))
                .await;
        assert!(!is_err, "orlo_list failed: {:?}", res);
        let entry = &res["tools"]["sample-dock"];
        assert_eq!(entry["label"], json!("Sample Dock"));
        assert!(
            entry.get("native_dock").is_none(),
            "orlo_list MUST strip native_dock: {:?}",
            entry
        );
        assert!(
            entry.get("client_script").is_none(),
            "orlo_list MUST strip client_script: {:?}",
            entry
        );
        assert_eq!(entry["ui"]["header_enabled"], json!(true));

        let _ = fs::remove_dir_all(&dir);
    }
}
