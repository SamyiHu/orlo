//! Pure-Rust ACP Supervisor Control Plane.
//!
//! Modular layout:
//! - `pool`: Multiplexed ACP connection pool & idle lifecycle reaper.
//! - `permissions`: Policy evaluation, PrivacyGate boundary checks & semantic purpose synthesis.
//! - `auto_title`: Fast one-shot ACP auto-titling & title sanitizer.
//! - `stream`: JSON-RPC event normalization, workspace snapshots & usage/cache enrichment.
//! - `mod`: Core public types, session lifecycle CRUD, prompting, handoff & Run Tracker.

mod auto_title;
mod permissions;
mod pool;
mod stream;
pub(super) fn format_static_session_preamble(
    is_en: bool,
    scope_kind: &str,
    has_workspace_binding: bool,
    cwd_norm: &str,
    worktree_path: Option<&str>,
) -> String {
    let mut base = if is_en {
        if has_workspace_binding {
            format!(
                "You are running inside Personal AI Workbench (scope=`{}`).\nWorking directory: `{}`{}.\nYou may use the mounted orlo-runtime MCP to search knowledge, read/update local memory, run or inspect deterministic workflows, or submit evolution proposals, but you must never bypass L2 human approval gates.\nWhen calling any tool (shell commands, file edits, or MCP tools): if parameters include toolSummary / purpose / description, write a brief plain-English explanation of your intent (10–25 words; do not echo the raw tool name), and state your goal concisely before risky actions.",
                scope_kind,
                cwd_norm,
                worktree_path
                    .map(|wt| format!(" (isolated Git Worktree: `{}`)", wt))
                    .unwrap_or_default()
            )
        } else {
            format!(
                "You are running inside Personal AI Workbench (scope=`{}`).\nFree-chat mode (no project repository is bound; answer the operator's question directly without assuming it is about this workbench source code).\nYou may use the mounted orlo-runtime MCP to search knowledge, read/update local memory, run or inspect deterministic workflows, or submit evolution proposals, but you must never bypass L2 human approval gates.\nWhen calling any tool (shell commands, file edits, or MCP tools): if parameters include toolSummary / purpose / description, write a brief plain-English explanation of your intent (10–25 words; do not echo the raw tool name), and state your goal concisely before risky actions.",
                scope_kind
            )
        }
    } else if has_workspace_binding {
        format!(
            "你正在 Personal AI Workbench 中运行（scope=`{}`）。\n当前工作目录：`{}`{}。\n你可通过挂载的 orlo-runtime MCP 查询知识库、检索或更新本地记忆库、启动/检查确定性工作流或提交进化提案，但不得绕过 L2 人工门禁。\n调用任何工具（含终端命令、文件编辑及 MCP 工具）时：若参数支持 toolSummary / purpose / description，请务必用一句简短自然的中文人话说明想做什么（15–30字，勿填英文或复读工具名）；执行命令或修改文件前也先用一句简短中文说明意图。",
            scope_kind,
            cwd_norm,
            worktree_path
                .map(|wt| format!("（独立 Git Worktree：`{}`）", wt))
                .unwrap_or_default()
        )
    } else {
        format!(
            "你正在 Personal AI Workbench 中运行（scope=`{}`）。\n当前为无项目自由对话模式（未绑定特定代码仓库，请直接围绕操作员问题回答，切勿默认假定操作员在询问工作台本身源码）。\n你可通过挂载的 orlo-runtime MCP 查询知识库、检索或更新本地记忆库、启动/检查确定性工作流，但不得绕过 L2 人工门禁。\n调用任何工具（含终端命令、文件编辑及 MCP 工具）时：若参数支持 toolSummary / purpose / description，请务必用一句简短自然的中文人话说明想做什么（15–30字，勿填英文或复读工具名）；执行命令或修改文件前也先用一句简短中文说明意图。",
            scope_kind
        )
    };
    if scope_kind == "thread" {
        if is_en {
            base.push_str("\n\n[Built-In Sub-Session Delegation]\nWhen delegating research, code edits, code review, or parallel investigations, prefer Orlo's native MCP tools `orlo_acp_delegate` / `orlo_acp_fanout` (they create visible child sub-sessions in the sidebar with live streaming thoughts/tool calls, independent permission cards, and live `orlo_acp_steer` intervention/cancellation). Keep using engine-native specialized subagents when specifically needed (e.g., vendor-exclusive capabilities such as image generation).");
            base.push_str("\n\n[Built-In Browser Automation]\nThe desktop built-in browser expands automatically with a visible AI cursor whenever navigated or acted upon (pass reveal=false for silent background loading/offscreen screenshots). For multi-step or high-frequency clicking/browsing, prefer delegating to a fast Flash low-thinking browser sub-agent via `orlo_acp_delegate(role=\"browser\", async_mode=true, ...)` so browsing runs full-duplex in parallel; intervene anytime with `orlo_acp_steer(sub_session_id, mode=\"steer\"|\"queue\"|\"cancel\")` or take over directly. You may use either MCP `orlo_browser_*` tools (supporting batch `actions: [...]` + `snapshot_after: true`) or the direct CLI tool `wf browser <open|snap|act|batch|shot|show|hide>`.");
            base.push_str("\n\n[Built-In Desktop Computer-Use]\nTo inspect, screenshot, read output logs, or operate local Windows engineering desktop apps (EDA/PCB/IDE/MCU programmers/oscilloscopes), use MCP `orlo_desktop_windows`, `orlo_desktop_snapshot`, `orlo_desktop_read_text`, `orlo_desktop_screenshot`, `orlo_desktop_act` OR CLI `wf desktop <windows|bind|snap|text|shot|act|batch>`. Coordinates use window-relative `[0..1000]` normalized space; screenshots save under `runs/desktop_captures/` and support `--som`, `--grid`, and `--crop x,y,w,h` ROI zoom.");
        } else {
            base.push_str("\n\n【原生子会话委派指南】\n需要派发调研（research）、代码修改、独立审查或并行排查子代理时，优先调用 Orlo 挂载的 `orlo_acp_delegate` / `orlo_acp_fanout`（会自动创建左侧可视化子会话树，支持点进实时观看流式思考与工具调用、独立权限审批及 `orlo_acp_steer` 中途插话/停止）；仅在需要引擎专有内置能力（如原生生图等）时再使用引擎内置子代理。");
            base.push_str("\n\n【内置浏览器协同指南】\n桌面端内置浏览器会在打开/导航/操作时自动展开右侧分栏并显示 AI 可视化光标（后台静默预加载或离屏截图可传 reveal=false）。对于多步或高频点击浏览任务，建议优先派发独立极速浏览器子代理：`orlo_acp_delegate(role=\"browser\", async_mode=true, ...)`（默认自动选用各家 Flash/Fast 模型 + 最低思考档 + Warm 复用），实现全双工并行；主 Agent 可随时通过 `orlo_acp_steer(sub_session_id, mode=\"steer\"|\"queue\"|\"cancel\")` 实时干预或中止并亲自接管。浏览器操作既可走 MCP 口 `orlo_browser_*`（支持 `actions: [...]` 批量动作与 `snapshot_after: true`），也可直接走命令行工具口 `wf browser <open|snap|act|batch|shot|show|hide>`。");
            base.push_str("\n\n【内置桌面软件协同指南】\n如需查看、截屏核对、读取编译/烧录日志或操控本机 Windows 工程桌面软件（如嘉立创 EDA、Keil、MCU 烧录/测试上位机、示波器等），既可调用 MCP 工具 `orlo_desktop_windows` / `orlo_desktop_snapshot` / `orlo_desktop_read_text` / `orlo_desktop_screenshot` / `orlo_desktop_act`，也可直接调用命令行 `wf desktop <windows|bind|snap|text|shot|act|batch>`。支持窗口相对归一化 `[0..1000]` 坐标、`--som` 控件编号框、`--grid` 标尺网格与 `--crop x,y,w,h` 局部放大截图（图片保存于 `runs/desktop_captures/`）。");
        }
    }
    base
}

#[cfg(test)]
mod tests;

#[allow(unused_imports)]
use auto_title::{
    build_auto_title_prompt, has_cjk, is_substantive_title_prompt, truncate_clean,
};
#[allow(unused_imports)]
pub(crate) use auto_title::sanitize_generated_title;
pub use permissions::{
    assess_background_daemon_confirm_warning, assess_permission_privacy,
    assess_permission_privacy_for_policy, assess_permission_privacy_with_cwd,
    cap_permission_for_supervision_mode, infer_effective_tool_kind,
    is_triage_readonly_tool_allowed, normalize_wf_tool_name, permission_approval_key,
    select_allow_option_id, should_auto_approve, ALL_WF_TOOLS, SAFE_ACP_EDIT_KINDS,
    SAFE_ACP_READ_KINDS, SAFE_ACP_TRIAGE_KINDS, SAFE_WF_READ_TOOLS, TRIAGE_ALLOWED_WF_TOOLS,
    VALID_PERMISSION_POLICIES,
};
#[allow(unused_imports)]
use permissions::{
    extract_recent_rationale_snippet, extract_tool_call_content_text, is_sensitive_text,
    path_escapes_workspace,
};
pub(crate) use permissions::has_disallowed_runs_reference;
#[allow(unused_imports)]
pub(crate) use permissions::{
    build_permission_purpose, build_permission_purpose_for_locale, PermissionPurposeInfo,
};
pub use pool::SupervisorReapReport;
#[allow(unused_imports)]
use pool::PooledConnection;
pub use stream::extract_param_patches;
#[allow(unused_imports)]
use stream::{
    compute_tokens_per_sec, detect_silent_compaction_drop, effective_context_used,
    enrich_dsh_projcache_usage_from_path, estimate_chunk_tokens, extract_chunk_text,
    extract_tool_result_text, flush_handoff_tools, infer_model_context_window_and_compact,
    is_dsh_provider, is_safe_session_filename, reconcile_post_usage_compaction, short_path_tail,
    summarize_handoff_tool_event, ActiveStreamSpeedMeter, ReadFileFingerprint,
};
#[allow(unused_imports)]
pub(crate) use stream::{
    build_workspace_snapshot, enrich_dsh_projcache_usage,
    merge_acp_usage_with_step_delta,
};
#[cfg(test)]
pub(crate) use stream::merge_acp_usage;

use crate::acp::{
    load_providers, AcpClient, AcpError, ExitHandler, NotificationHandler, RequestHandler,
};
use crate::paths::norm_slash;
use crate::privacy::PrivacyGate;
use crate::store::{self, now_iso_utc, SupervisorSessionRow};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, oneshot, Mutex};

const RUN_TRACKER_STEP_ID: &str = "__run_tracker__";

const PERMISSION_STORM_REJECTION_LIMIT: u32 = 3;

const PERMISSION_MAX_PENDING_QUEUE: usize = 12;

const HANDOFF_MAX_CHARS: usize = 36_000;

pub(super) const INTERNAL_CAPTURE_MAX_BYTES: usize = 24_000;

const MAX_COMPACTION_TOUCHED_FILES: usize = 24;

const HANDOFF_SUMMARY_TIMEOUT_SECS: u64 = 75;

const WORKSPACE_SNAPSHOT_MAX_CHARS: usize = 1_200;

const READ_DEDUP_MIN_BYTES: usize = 512;

const READ_DEDUP_TURN_WINDOW: u32 = 6;

const READ_DEDUP_MAX_ENTRIES: usize = 256;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PromptAttachment {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub path: String,
    pub url: String,
    #[serde(default)]
    pub size_bytes: u64,
}

pub struct GraphNodeTaskOpts<'a> {
    pub provider_id: Option<&'a str>,
    pub node_title: Option<&'a str>,
    pub tool_packs: &'a [String],
    pub writable_workspace: bool,
    pub reuse_pool: bool,
    pub timeout_sec: u64,
    pub inject_memory: bool,
    pub project_id: Option<&'a str>,
    pub supervision_mode_override: Option<&'a str>,
    pub permission_policy_override: Option<&'a str>,
    pub config_overrides: HashMap<String, String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CreateThreadOpts {
    #[serde(default)]
    pub session_id: Option<String>,
    pub provider_id: Option<String>,
    pub title: Option<String>,
    pub project_id: Option<String>,
    pub cwd: Option<String>,
    pub worktree_path: Option<String>,
    pub permission_policy: Option<String>,
    pub supervision_mode: Option<String>,
    pub scope_kind: Option<String>,
    pub initial_prompt: Option<String>,
    #[serde(default)]
    pub inject_memory: Option<bool>,
    #[serde(default)]
    pub extra_preamble: Option<String>,
    #[serde(default)]
    pub disabled_mcp_servers: Option<Vec<String>>,
    #[serde(default)]
    pub attachments: Vec<PromptAttachment>,
    #[serde(default)]
    pub auto_title: Option<bool>,
    #[serde(default)]
    pub tool_packs: Vec<String>,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub config_overrides: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingPermissionPublic {
    pub request_id: String,
    pub session_id: String,
    pub tool_call_id: String,
    pub tool_title: String,
    pub tool_kind: String,
    pub raw_input: Value,
    pub options: Vec<Value>,
    pub privacy_warning: Option<String>,
    pub purpose: String,
    pub purpose_source: String,
    pub action_category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_rationale: Option<String>,
    pub created_at: String,
}

struct PendingPermissionEntry {
    pub(super) public: PendingPermissionPublic,
    pub(super) tx: Option<oneshot::Sender<Value>>,
}

#[derive(Debug, Clone)]
pub struct SupervisorError {
    pub status_code: u16,
    pub code: String,
    pub message: String,
    pub stderr_tail: String,
    pub exit_code: Option<i32>,
}

impl SupervisorError {
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status_code: 404,
            code: "not_found".to_string(),
            message: msg.into(),
            stderr_tail: String::new(),
            exit_code: None,
        }
    }

    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status_code: 400,
            code: "bad_request".to_string(),
            message: msg.into(),
            stderr_tail: String::new(),
            exit_code: None,
        }
    }

    pub fn from_acp(prefix: &str, err: AcpError) -> Self {
        Self {
            status_code: 400,
            code: err.code,
            message: format!("{}: {}", prefix, err.message),
            stderr_tail: err.stderr_tail,
            exit_code: err.exit_code,
        }
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            status_code: 500,
            code: "internal_error".to_string(),
            message: msg.into(),
            stderr_tail: String::new(),
            exit_code: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct QueuedPrompt {
    pub id: String,
    pub text: String,
    pub step_id: Option<String>,
    pub refresh_snapshot: bool,
    pub attachments: Vec<PromptAttachment>,
    pub queued_at: String,
}

#[derive(Debug, Clone)]
pub struct PostTurnContext {
    pub session_id: String,
    pub scope_kind: String,
    pub provider_id: String,
    pub project_id: Option<String>,
    pub cwd: Option<String>,
    pub worktree_path: Option<String>,
    pub supervision_mode: String,
    pub permission_policy: String,
    pub turn_index: u32,
    pub last_assistant_reply: String,
}

pub type PostTurnHookCallback =
    Arc<dyn Fn(PostTurnContext) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

pub(super) struct CompactionPacket {
    pub(super) preamble: String,
    pub(super) handoff_summary: Option<String>,
    pub(super) before_turns: usize,
    pub(super) omitted_items: usize,
    pub(super) compacted_chars: usize,
    pub(super) touched_files: Vec<String>,
    pub(super) summary_preview: String,
}

struct LiveSessionState {
    pub(super) record: SupervisorSessionRow,
    pub(super) context_preamble: String,
    pub(super) context_sent: bool,
    pub(super) thought_buf: String,
    pub(super) thought_started_at: Option<String>,
    pub(super) msg_buf: String,
    pub(super) tool_calls: HashMap<String, Value>,
    pub(super) pending_permissions: HashMap<String, PendingPermissionEntry>,
    pub(super) session_allow_always: HashSet<String>,
    pub(super) session_reject_always: HashSet<String>,
    pub(super) rejection_streak: HashMap<String, u32>,
    pub(super) turn_index: u32,
    pub(super) read_file_cache: HashMap<(PathBuf, usize, Option<usize>), ReadFileFingerprint>,
    pub(super) active_turn: Option<tokio::task::JoinHandle<()>>,
    pub(super) turn_started_at: Option<Instant>,
    pub(super) speed_meter: ActiveStreamSpeedMeter,
    pub(super) prev_turn_usage_snapshot: Option<(u64, u64, u64)>,
    pub(super) native_slash_commands: Vec<String>,
    pub(super) native_compacting: bool,
    pub(super) internal_capture_active: bool,
    pub(super) internal_capture_buf: String,
    pub(super) compaction_summary_buf: String,
    pub(super) compaction_before_tokens: Option<u64>,
    pub(super) pending_explicit_native_compact: Option<Option<u64>>,
    pub(super) last_context_peak_tokens: u64,
    pub(super) cancel_requested_at: Option<Instant>,
    pub(super) suppress_autonomous_until: Option<Instant>,
    pub(super) last_activity: Instant,
    pub(super) auto_title_enabled: bool,
    pub(super) title_manually_set: bool,
    pub(super) title_ai_generated: bool,
    pub(super) title_auto_in_flight: bool,
    pub(super) first_user_prompt: String,
    pub(super) last_assistant_reply: String,
    pub(super) last_turn_rationale: Option<String>,
    pub(super) prompt_queue: VecDeque<QueuedPrompt>,
    pub(super) queue_rev: u64,
    pub(super) steering_in_flight: bool,
}

struct LiveSession {
    pub(super) conn: Arc<PooledConnection>,
    pub(super) stream_tx: broadcast::Sender<Value>,
    pub(super) state: Mutex<LiveSessionState>,
}

pub struct SupervisorManager {
    data_dir: PathBuf,
    global_events_tx: broadcast::Sender<Value>,
    api_endpoint: Mutex<(String, String)>,
    browser_tokens: Mutex<(String, String)>,
    desktop_tokens: Mutex<(String, String)>,
    pool: Mutex<HashMap<(String, String), Arc<PooledConnection>>>,
    pool_lock: Mutex<()>,
    live: Mutex<HashMap<String, Arc<LiveSession>>>,
    parent_children: Mutex<HashMap<String, HashSet<String>>>,
    auto_track_runs: std::sync::Mutex<std::collections::HashSet<String>>,
    self_weak: Mutex<Weak<SupervisorManager>>,
    post_turn_hook: Mutex<Option<PostTurnHookCallback>>,
    bg_tasks: std::sync::OnceLock<Arc<crate::background_tasks::BackgroundTaskManager>>,
}

/// Extracts a human-readable model label from ACP `config_options` (supports flat and grouped options).
pub fn extract_model_label_from_config(config_options: &Value) -> Option<String> {
    let opts = config_options.as_array()?;
    let model_opt = opts.iter().find(|item| {
        item.get("id").and_then(|v| v.as_str()) == Some("model")
            || item.get("category").and_then(|v| v.as_str()) == Some("model")
    })?;
    let cur = model_opt
        .get("currentValue")
        .or_else(|| model_opt.get("value"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let label_of = |choice: &Value| -> Option<String> {
        choice
            .get("name")
            .or_else(|| choice.get("label"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    if let Some(choices) = model_opt.get("options").and_then(|v| v.as_array()) {
        for choice in choices {
            if let Some(sub_list) = choice.get("options").and_then(|v| v.as_array()) {
                for sub in sub_list {
                    let val = sub.get("value").and_then(|v| v.as_str()).unwrap_or("");
                    if val == cur {
                        if let Some(name) = label_of(sub) {
                            return Some(name);
                        }
                    }
                }
            } else {
                let val = choice.get("value").and_then(|v| v.as_str()).unwrap_or("");
                if val == cur {
                    if let Some(name) = label_of(choice) {
                        return Some(name);
                    }
                }
            }
        }
    }
    Some(cur.to_string())
}

/// Extracts the `model` select option object if it contains a non-empty `options` array.
pub fn extract_model_option_from_config(config_options: &Value) -> Option<Value> {
    let opts = config_options.as_array()?;
    let model_opt = opts.iter().find(|item| {
        let is_model = item.get("id").and_then(|v| v.as_str()) == Some("model")
            || item.get("category").and_then(|v| v.as_str()) == Some("model");
        let has_choices = item
            .get("options")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        is_model && has_choices
    })?;
    Some(model_opt.clone())
}

fn collect_config_choices(opt: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Some(choices) = opt.get("options").and_then(|v| v.as_array()) else {
        return out;
    };
    let push_item = |item: &Value, dst: &mut Vec<(String, String)>| {
        let Some(val) = item
            .get("value")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let label = item
            .get("name")
            .or_else(|| item.get("label"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or(val);
        dst.push((val.to_string(), label.to_string()));
    };
    for choice in choices {
        if let Some(sub_list) = choice.get("options").and_then(|v| v.as_array()) {
            for sub in sub_list {
                push_item(sub, &mut out);
            }
        } else {
            push_item(choice, &mut out);
        }
    }
    out
}

/// Selects the best vendor-neutral Flash/Fast model value from ACP `config_options`
/// for high-frequency browser actions (returns `None` when no fast candidate exists).
pub fn select_fast_flash_model_from_config(config_options: &Value) -> Option<String> {
    let model_opt = extract_model_option_from_config(config_options)?;
    let choices = collect_config_choices(&model_opt);
    let mut best: Option<(i32, String)> = None;
    for (val, label) in choices {
        let hay = format!("{} {}", val, label).to_ascii_lowercase();
        let tokens: Vec<&str> = hay
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|s| !s.is_empty())
            .collect();
        let has_tok = |t: &str| tokens.contains(&t);
        let has_flash = hay.contains("flash");
        let is_heavy = has_tok("opus")
            || has_tok("pro")
            || has_tok("reasoner")
            || has_tok("deep")
            || has_tok("ultra")
            || has_tok("xhigh")
            || has_tok("o1")
            || has_tok("o3")
            || has_tok("r1");
        if !has_flash && is_heavy {
            continue;
        }
        let score = if has_flash
            && !has_tok("lite")
            && !has_tok("thinking")
            && !has_tok("8b")
        {
            100
        } else if has_flash {
            85
        } else if has_tok("haiku")
            || has_tok("mini")
            || has_tok("turbo")
            || has_tok("fast")
            || has_tok("nano")
            || has_tok("lite")
        {
            75
        } else {
            0
        };
        if score > 0 {
            let replace = match &best {
                Some((prev, _)) => score > *prev,
                None => true,
            };
            if replace {
                best = Some((score, val));
            }
        }
    }
    best.map(|(_, v)| v)
}

const EFFORT_CONFIG_IDS: &[&str] = &[
    "reasoning_effort",
    "effort",
    "thinking_level",
    "thinking_budget",
    "thinking",
    "thought_level",
];

/// Extracts the thinking/reasoning effort select option object if it contains a non-empty `options` array.
pub fn extract_effort_option_from_config(config_options: &Value) -> Option<Value> {
    let opts = config_options.as_array()?;
    let eff_opt = opts.iter().find(|item| {
        let id = item
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let cat = item
            .get("category")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let is_effort = EFFORT_CONFIG_IDS.contains(&id.as_str())
            || cat == "thought_level"
            || EFFORT_CONFIG_IDS.contains(&cat.as_str());
        let has_choices = item
            .get("options")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        is_effort && has_choices
    })?;
    Some(eff_opt.clone())
}

/// Resolves a requested thinking/reasoning effort value against a provider's live ACP `config_options`,
/// returning `(config_id, matched_value)` with graceful tier mapping across vendors.
pub fn resolve_effort_option_from_config(
    config_options: &Value,
    requested: &str,
) -> Option<(String, String)> {
    let req = requested.trim();
    if req.is_empty() || req.eq_ignore_ascii_case("default") {
        return None;
    }
    let eff_opt = extract_effort_option_from_config(config_options)?;
    let cid = eff_opt.get("id").and_then(|v| v.as_str())?.trim().to_string();
    let choices = collect_config_choices(&eff_opt);
    if choices.is_empty() {
        return None;
    }
    let req_lower = req.to_ascii_lowercase();
    // 1. Exact case-insensitive match on value or label
    if let Some((val, _)) = choices.iter().find(|(v, l)| {
        v.trim().eq_ignore_ascii_case(&req_lower) || l.trim().eq_ignore_ascii_case(&req_lower)
    }) {
        return Some((cid, val.clone()));
    }
    // 2. Semantic tier fallback across vendors (e.g., xhigh -> max/high, minimal -> low/none)
    let fallback_order: &[&str] = match req_lower.as_str() {
        "none" | "off" | "disabled" | "0" => &["none", "off", "disabled", "0", "minimal", "low"],
        "minimal" | "min" | "auto:minimal" => {
            &["minimal", "min", "low", "none", "off", "disabled", "fast"]
        }
        "low" | "fast" => &["low", "minimal", "fast", "medium"],
        "medium" | "med" | "normal" | "balanced" | "standard" => {
            &["medium", "med", "normal", "balanced", "standard", "low", "high"]
        }
        "high" | "deep" => &["high", "deep", "xhigh", "max", "medium"],
        "xhigh" | "max" | "extra_high" | "very_high" | "highest" | "ultra" => &[
            "xhigh",
            "extra_high",
            "very_high",
            "max",
            "highest",
            "ultra",
            "high",
        ],
        _ => return None,
    };
    for candidate in fallback_order {
        if let Some((val, _)) = choices.iter().find(|(v, l)| {
            let vl = v.trim().to_ascii_lowercase();
            let ll = l.trim().to_ascii_lowercase();
            vl == *candidate || ll == *candidate
        }) {
            return Some((cid, val.clone()));
        }
    }
    None
}

/// Selects the lowest-latency / minimal-thinking effort option `(config_id, value)`
/// from ACP `config_options` when available.
pub fn select_minimal_effort_from_config(config_options: &Value) -> Option<(String, String)> {
    let eff_opt = extract_effort_option_from_config(config_options)?;
    let cid = eff_opt.get("id").and_then(|v| v.as_str())?.trim().to_string();
    let choices = collect_config_choices(&eff_opt);
    let mut best: Option<(i32, String)> = None;
    for (val, label) in choices {
        let vl = val.trim().to_ascii_lowercase();
        let ll = label.trim().to_ascii_lowercase();
        let score = if vl == "minimal" || ll == "minimal" || ll.contains("minimal") {
            100
        } else if vl == "low" || ll == "low" {
            95
        } else if matches!(vl.as_str(), "none" | "off" | "disabled" | "0")
            || matches!(ll.as_str(), "none" | "off" | "disabled")
        {
            85
        } else if vl == "fast" || ll == "fast" {
            80
        } else {
            0
        };
        if score > 0 {
            let replace = match &best {
                Some((prev, _)) => score > *prev,
                None => true,
            };
            if replace {
                best = Some((score, val));
            }
        }
    }
    best.map(|(_, v)| (cid, v))
}

fn truncate_activity_text(raw: &str, max_chars: usize) -> String {
    let clean = raw
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    if clean.chars().count() <= max_chars {
        clean.to_string()
    } else {
        let mut s: String = clean.chars().take(max_chars.saturating_sub(1)).collect();
        s.push('…');
        s
    }
}

impl SupervisorManager {
    pub fn new(data_dir: PathBuf, global_events_tx: broadcast::Sender<Value>) -> Arc<Self> {
        let _ = store::repair_switched_session_providers(&data_dir);
        let mgr = Arc::new(Self {
            data_dir,
            global_events_tx,
            api_endpoint: Mutex::new((String::new(), String::new())),
            browser_tokens: Mutex::new((String::new(), String::new())),
            desktop_tokens: Mutex::new((String::new(), String::new())),
            pool: Mutex::new(HashMap::new()),
            pool_lock: Mutex::new(()),
            live: Mutex::new(HashMap::new()),
            parent_children: Mutex::new(HashMap::new()),
            auto_track_runs: std::sync::Mutex::new(std::collections::HashSet::new()),
            self_weak: Mutex::new(Weak::new()),
            post_turn_hook: Mutex::new(None),
            bg_tasks: std::sync::OnceLock::new(),
        });
        if let Ok(mut g) = mgr.self_weak.try_lock() {
            *g = Arc::downgrade(&mgr);
        }
        mgr
    }

    pub fn set_bg_tasks(&self, mgr: Arc<crate::background_tasks::BackgroundTaskManager>) {
        let _ = self.bg_tasks.set(mgr);
    }

    pub fn bg_tasks(&self) -> Option<Arc<crate::background_tasks::BackgroundTaskManager>> {
        self.bg_tasks.get().cloned()
    }

    pub async fn is_session_turn_active(&self, session_id: &str) -> bool {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        let Some(live) = live_opt else {
            return false;
        };
        let st = live.state.lock().await;
        let has_turn = st
            .active_turn
            .as_ref()
            .map(|h| !h.is_finished())
            .unwrap_or(false);
        has_turn
            || !st.pending_permissions.is_empty()
            || matches!(
                st.record.status.as_str(),
                "RUNNING" | "CONNECTING" | "WAITING_PERMISSION"
            )
    }

    pub async fn session_idle_elapsed_sec(&self, session_id: &str) -> Option<f64> {
        let live = self.live.lock().await.get(session_id).cloned()?;
        let st = live.state.lock().await;
        Some(st.last_activity.elapsed().as_secs_f64())
    }

    fn build_static_and_project_preamble(
        &self,
        rec: &SupervisorSessionRow,
        effective_cwd: &Path,
        has_workspace_binding: bool,
        extra_preamble: Option<&str>,
    ) -> (String, Option<Value>) {
        let cwd_norm = norm_slash(effective_cwd);
        let is_en = crate::settings::is_english_locale(&self.data_dir);
        let mut preamble = format_static_session_preamble(
            is_en,
            &rec.scope_kind,
            has_workspace_binding,
            &cwd_norm,
            rec.worktree_path.as_deref(),
        );
        if rec.supervision_mode == "triage" {
            preamble.push_str(if is_en {
                "\n\n[Read-Only Triage Guardrail]\nThis session is locked to read-only `triage` mode. Do NOT edit, write, or delete files or run mutating/shell commands—the host permission gate will reject non-read-only tool calls automatically. Stick to read/search/inspection tools."
            } else {
                "\n\n【只读 Triage 模式硬约束】\n当前会话已锁定为只读 `triage` 模式：严禁写入、修改、删除文件或执行命令，服务端权限闸门会自动拒绝所有非只读工具调用。请仅使用只读检索、阅读与分析工具。"
            });
        }
        let project_cfg = self.append_project_rules_and_disabled_skills(&mut preamble, rec);
        if let Some(extra) = extra_preamble
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            preamble.push_str("\n\n");
            preamble.push_str(extra);
        }
        (preamble, project_cfg)
    }

    fn append_project_rules_and_disabled_skills(
        &self,
        preamble: &mut String,
        rec: &SupervisorSessionRow,
    ) -> Option<Value> {
        let project_cfg = rec
            .project_id
            .as_deref()
            .and_then(|pid| crate::git::get_project(&self.data_dir, pid).ok());

        if let Some(ref pcfg) = project_cfg {
            let rules_note = pcfg
                .get("rules_note")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !rules_note.is_empty() {
                let gate = PrivacyGate::from_data_dir(&self.data_dir).with_source("项目规则");
                preamble.push_str("\n\n[Project Rules]\n");
                preamble.push_str(&gate.sanitize_text(rules_note));
            }
            let mut disabled_skills: Vec<String> = pcfg
                .get("disabled_skills")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| {
                            x.as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(String::from)
                        })
                        .collect()
                })
                .unwrap_or_default();
            if !disabled_skills.is_empty() {
                disabled_skills.sort();
                disabled_skills.dedup();
                preamble.push_str(
                    "\n\n[Project Disabled Skills]\nDo not activate these skills for this project: ",
                );
                preamble.push_str(&disabled_skills.join(", "));
            }
        }
        project_cfg
    }

    /// Links a delegated / SwarmBoard child sub-session to its parent session so
    /// mid-session parent policy changes propagate cleanly (capped by child supervision_mode).
    pub async fn register_child_session(&self, parent_session_id: &str, child_session_id: &str) {
        let p = parent_session_id.trim();
        let c = child_session_id.trim();
        if p.is_empty() || c.is_empty() || p == c {
            return;
        }
        self.parent_children
            .lock()
            .await
            .entry(p.to_string())
            .or_default()
            .insert(c.to_string());
    }

    pub async fn emit_bg_task_to_session(
        &self,
        session_id: &str,
        task: &crate::background_tasks::BackgroundTaskRecord,
    ) {
        if let Some(live) = self.live.lock().await.get(session_id).cloned() {
            let _ = live.stream_tx.send(json!({
                "type": "bg_task_update",
                "task": task,
            }));
        }
    }

    fn settle_session_acp_bg_tasks(
        &self,
        session_id: &str,
        live_opt: Option<&Arc<LiveSession>>,
        final_status: &str,
    ) {
        let Some(bg) = self.bg_tasks.get() else {
            return;
        };
        let settled = bg.settle_non_daemon_acp_tasks(session_id, final_status);
        if let Some(live) = live_opt {
            for rec in settled {
                let _ = live.stream_tx.send(json!({
                    "type": "bg_task_update",
                    "task": rec,
                }));
            }
        }
    }

    pub async fn set_post_turn_hook(&self, cb: PostTurnHookCallback) {
        *self.post_turn_hook.lock().await = Some(cb);
    }

    pub async fn emit_session_event(&self, session_id: &str, kind: &str, payload: Value) {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        if let Some(live) = live_opt {
            let st = live.state.lock().await;
            self.persist_and_emit(&live, &st.record, kind, payload);
        } else if let Ok(Some(rec)) = store::get_supervisor_session(&self.data_dir, session_id) {
            let _ = store::append_supervisor_event(
                &self.data_dir,
                &rec.session_id,
                rec.run_id.as_deref(),
                rec.step_id.as_deref(),
                kind,
                &payload,
            );
        }
    }

    pub fn events_sender(&self) -> broadcast::Sender<Value> {
        self.global_events_tx.clone()
    }

    pub async fn set_api_endpoint(&self, base_url: String, token: String) {
        *self.api_endpoint.lock().await = (base_url, token);
    }

    pub async fn set_browser_tokens(&self, rw_token: String, ro_token: String) {
        *self.browser_tokens.lock().await = (rw_token, ro_token);
    }

    pub async fn set_desktop_tokens(&self, rw_token: String, ro_token: String) {
        *self.desktop_tokens.lock().await = (rw_token, ro_token);
    }

    pub(super) async fn browser_token_for_mode(&self, supervision_mode: &str) -> String {
        let (rw, ro) = self.browser_tokens.lock().await.clone();
        if supervision_mode == "triage" {
            ro
        } else {
            rw
        }
    }

    pub(super) async fn desktop_token_for_mode(&self, supervision_mode: &str) -> String {
        let (rw, ro) = self.desktop_tokens.lock().await.clone();
        if supervision_mode == "triage" {
            ro
        } else {
            rw
        }
    }

    pub fn is_live(&self, session_id: &str) -> bool {
        self.live
            .try_lock()
            .ok()
            .and_then(|g| g.get(session_id).map(|s| s.conn.client.is_running()))
            .unwrap_or(false)
    }

    /// True if `session_id` exists in SQLite with a non-null `run_id` (created by Python RunEngine).
    pub fn is_run_owned_in_db(&self, session_id: &str) -> bool {
        store::get_supervisor_session(&self.data_dir, session_id)
            .ok()
            .flatten()
            .map(|r| r.run_id.is_some())
            .unwrap_or(false)
    }

    pub fn list_providers(&self) -> Value {
        crate::acp::list_providers_json(&self.data_dir)
    }

    pub async fn test_provider(&self, provider_id: &str) -> Value {
        crate::acp::test_provider(&self.data_dir, provider_id).await
    }

    fn provider_config_cache_path(data_dir: &Path) -> PathBuf {
        data_dir.join("runs").join("provider_config_cache.json")
    }

    fn load_provider_config_cache_for_model(
        data_dir: &Path,
        provider_id: &str,
        model: Option<&str>,
    ) -> Option<Value> {
        let pid = provider_id.trim();
        if pid.is_empty() {
            return None;
        }
        let text = fs::read_to_string(Self::provider_config_cache_path(data_dir)).ok()?;
        let parsed: Value = serde_json::from_str(&text).ok()?;
        let entry = parsed.get(pid)?;
        if let Some(want_m) = model.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(opts) = entry
                .get("by_model")
                .and_then(|m| m.get(want_m))
                .filter(|v| v.as_array().map(|a| !a.is_empty()).unwrap_or(false))
            {
                return Some(opts.clone());
            }
            if let Some(opts) = entry
                .get("config_options")
                .filter(|v| v.as_array().map(|a| !a.is_empty()).unwrap_or(false))
            {
                if store::extract_active_model_id(opts, &json!({})) == want_m {
                    return Some(opts.clone());
                }
            }
            return None;
        }
        let opts = entry.get("config_options").filter(|v| v.is_array())?;
        if opts.as_array().map(|a| a.is_empty()).unwrap_or(true) {
            return None;
        }
        Some(opts.clone())
    }

    fn save_provider_config_cache(data_dir: &Path, provider_id: &str, config_options: &Value) {
        let pid = provider_id.trim();
        if pid.is_empty() {
            return;
        }
        let Some(arr) = config_options.as_array() else {
            return;
        };
        if arr.is_empty() {
            return;
        }
        let path = Self::provider_config_cache_path(data_dir);
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut root = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        let mut by_model = root
            .get(pid)
            .and_then(|e| e.get("by_model"))
            .and_then(|m| m.as_object())
            .cloned()
            .unwrap_or_default();
        let active_model = store::extract_active_model_id(config_options, &json!({}));
        if !active_model.is_empty() {
            by_model.insert(active_model, config_options.clone());
        }
        let mut entry = serde_json::Map::new();
        entry.insert("config_options".to_string(), config_options.clone());
        if !by_model.is_empty() {
            entry.insert("by_model".to_string(), Value::Object(by_model));
        }
        entry.insert("updated_at".to_string(), json!(crate::settings::utc_now_iso()));
        root.insert(pid.to_string(), Value::Object(entry));
        if let Ok(serialized) = serde_json::to_string_pretty(&Value::Object(root)) {
            let _ = fs::write(&path, format!("{}\n", serialized));
        }
    }

    /// Returns cached or freshly probed ACP `config_options` (model, reasoning_effort, mode, etc.)
    /// for a provider so the New Chat Home composer can offer pre-selection before Turn 1.
    pub async fn get_provider_config_options(
        &self,
        provider_id: &str,
        probe_if_empty: bool,
        refresh: bool,
        cwd: Option<&str>,
    ) -> Value {
        self.get_provider_config_options_for_model(provider_id, probe_if_empty, refresh, cwd, None)
            .await
    }

    /// Model-aware variant of `get_provider_config_options` that resolves model-dependent
    /// secondary options (such as per-model `thought_level` choices).
    pub async fn get_provider_config_options_for_model(
        &self,
        provider_id: &str,
        probe_if_empty: bool,
        refresh: bool,
        cwd: Option<&str>,
        model: Option<&str>,
    ) -> Value {
        let pid = provider_id.trim();
        if pid.is_empty() {
            return json!({
                "ok": true,
                "provider_id": "",
                "config_options": [],
                "source": "none",
            });
        }
        let want_model = model.map(str::trim).filter(|s| !s.is_empty());

        if !refresh {
            // 1. Live active sessions for this provider (zero latency, freshest)
            {
                let live_map = self.live.lock().await;
                for live in live_map.values() {
                    if let Ok(st) = live.state.try_lock() {
                        if st.record.provider_id == pid
                            && st
                                .record
                                .config_options
                                .as_array()
                                .map(|a| !a.is_empty())
                                .unwrap_or(false)
                        {
                            let matches_model = want_model
                                .map(|wm| {
                                    store::extract_active_model_id(&st.record.config_options, &json!({}))
                                        == wm
                                })
                                .unwrap_or(true);
                            if matches_model {
                                let opts = st.record.config_options.clone();
                                Self::save_provider_config_cache(&self.data_dir, pid, &opts);
                                return json!({
                                    "ok": true,
                                    "provider_id": pid,
                                    "config_options": opts,
                                    "source": "live",
                                });
                            }
                        }
                    }
                }
            }

            // 2. Persistent local provider cache (`runs/provider_config_cache.json`, model-aware)
            if let Some(cached) = Self::load_provider_config_cache_for_model(&self.data_dir, pid, want_model) {
                return json!({
                    "ok": true,
                    "provider_id": pid,
                    "config_options": cached,
                    "source": "cache",
                });
            }

            // 3. Most recent historical session in SQLite for this provider (and requested model)
            let dir_hist = self.data_dir.clone();
            let pid_hist = pid.to_string();
            let want_hist = want_model.map(String::from);
            let from_history = tokio::task::spawn_blocking(move || {
                store::list_supervisor_sessions(&dir_hist, None, None, 120)
                    .ok()
                    .and_then(|rows| {
                        rows.into_iter().find_map(|r| {
                            if r.provider_id == pid_hist
                                && r.config_options
                                    .as_array()
                                    .map(|a| !a.is_empty())
                                    .unwrap_or(false)
                            {
                                let matches_model = want_hist
                                    .as_deref()
                                    .map(|wm| {
                                        store::extract_active_model_id(&r.config_options, &json!({}))
                                            == wm
                                    })
                                    .unwrap_or(true);
                                if matches_model {
                                    Some(r.config_options)
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        })
                    })
            })
            .await
            .ok()
            .flatten();
            if let Some(opts) = from_history {
                Self::save_provider_config_cache(&self.data_dir, pid, &opts);
                return json!({
                    "ok": true,
                    "provider_id": pid,
                    "config_options": opts,
                    "source": "history",
                });
            }
        }

        if !probe_if_empty && !refresh {
            return json!({
                "ok": true,
                "provider_id": pid,
                "config_options": [],
                "source": "none",
            });
        }

        // 4. Lightweight on-demand ACP probe using the shared multiplexed connection pool
        //    (no MCP server launch; immediately closes ephemeral probe session while keeping pool warm).
        let spec = match self.find_provider_spec(pid) {
            Ok(s) => s,
            Err(_) => {
                return json!({
                    "ok": true,
                    "provider_id": pid,
                    "config_options": [],
                    "source": "unavailable",
                });
            }
        };
        let conn = match self.acquire_connection(&spec, "dev").await {
            Ok(c) => c,
            Err(_) => {
                return json!({
                    "ok": true,
                    "provider_id": pid,
                    "config_options": [],
                    "source": "unavailable",
                });
            }
        };
        let eff_cwd = cwd
            .map(str::trim)
            .filter(|s| !s.is_empty() && Path::new(s).is_dir())
            .map(String::from)
            .unwrap_or_else(|| norm_slash(&self.data_dir));
        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 25));
        let probe_res = conn
            .client
            .new_session(Path::new(&eff_cwd), json!([]), timeout)
            .await;
        match probe_res {
            Ok(res) => {
                let probe_sid = res
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let mut opts = res
                    .get("configOptions")
                    .filter(|v| v.is_array())
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                if opts.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
                    Self::save_provider_config_cache(&self.data_dir, pid, &opts);
                }
                // If caller requested a specific model whose secondary options (e.g. thought_level)
                // differ from the session default, switch model on the ephemeral probe session once.
                if let Some(wm) = want_model {
                    if !probe_sid.is_empty()
                        && store::extract_active_model_id(&opts, &json!({})) != wm
                    {
                        let model_opt_id = opts
                            .as_array()
                            .and_then(|arr| {
                                arr.iter().find(|item| {
                                    item.get("category")
                                        .and_then(|v| v.as_str())
                                        .map(|s| s.eq_ignore_ascii_case("model"))
                                        .unwrap_or(false)
                                        || item
                                            .get("id")
                                            .and_then(|v| v.as_str())
                                            .map(|s| s.eq_ignore_ascii_case("model"))
                                            .unwrap_or(false)
                                })
                            })
                            .and_then(|item| item.get("id").and_then(|v| v.as_str()))
                            .unwrap_or("model")
                            .to_string();
                        if let Ok(set_res) = conn
                            .client
                            .set_config_option(&probe_sid, &model_opt_id, wm, Duration::from_secs(10))
                            .await
                        {
                            if let Some(updated_opts) = set_res
                                .get("configOptions")
                                .filter(|v| v.as_array().map(|a| !a.is_empty()).unwrap_or(false))
                            {
                                opts = updated_opts.clone();
                                Self::save_provider_config_cache(&self.data_dir, pid, &opts);
                            }
                        }
                    }
                }
                if !probe_sid.is_empty() {
                    let close_conn = Arc::clone(&conn);
                    tokio::spawn(async move {
                        close_conn.client.close_session(&probe_sid).await;
                        if !close_conn.multiplex {
                            close_conn.client.close().await;
                        }
                    });
                } else if !conn.multiplex {
                    conn.client.close().await;
                }
                json!({
                    "ok": true,
                    "provider_id": pid,
                    "config_options": opts,
                    "source": "probe",
                })
            }
            Err(_) => {
                if !conn.multiplex {
                    conn.client.close().await;
                }
                json!({
                    "ok": true,
                    "provider_id": pid,
                    "config_options": [],
                    "source": "unavailable",
                })
            }
        }
    }

    pub async fn wait_for_turn(
        &self,
        session_id: &str,
        timeout: Duration,
    ) -> Result<(), SupervisorError> {
        let handle_opt = {
            let live = self
                .live
                .lock()
                .await
                .get(session_id)
                .cloned()
                .ok_or_else(|| {
                    SupervisorError::not_found(format!(
                        "Supervisor session '{}' is not active",
                        session_id
                    ))
                })?;
            let mut st = live.state.lock().await;
            st.active_turn.take()
        };
        if let Some(handle) = handle_opt {
            if tokio::time::timeout(timeout, handle).await.is_err() {
                let _ = self.cancel_turn(session_id).await;
                return Err(SupervisorError::bad_request(format!(
                    "Delegated turn timed out after {}s",
                    timeout.as_secs()
                )));
            }
        }
        Ok(())
    }

    /// Non-blocking snapshot of live `model` config options per provider_id (safe inside spawn_blocking).
    pub fn list_live_provider_model_options(&self) -> HashMap<String, Value> {
        let mut out = HashMap::new();
        let Ok(live_map) = self.live.try_lock() else {
            return out;
        };
        for live in live_map.values() {
            if let Ok(st) = live.state.try_lock() {
                if !out.contains_key(&st.record.provider_id) {
                    if let Some(opt) = extract_model_option_from_config(&st.record.config_options) {
                        out.insert(st.record.provider_id.clone(), opt);
                    }
                }
            }
        }
        out
    }

    /// Non-blocking snapshot of live thinking/reasoning effort config options per provider_id.
    pub fn list_live_provider_effort_options(&self) -> HashMap<String, Value> {
        let mut out = HashMap::new();
        let Ok(live_map) = self.live.try_lock() else {
            return out;
        };
        for live in live_map.values() {
            if let Ok(st) = live.state.try_lock() {
                if !out.contains_key(&st.record.provider_id) {
                    if let Some(opt) = extract_effort_option_from_config(&st.record.config_options) {
                        out.insert(st.record.provider_id.clone(), opt);
                    }
                }
            }
        }
        out
    }

    pub fn publish_delegation_updated(
        &self,
        parent_session_id: Option<&str>,
        sub_session_id: Option<&str>,
        delegation_id: Option<&str>,
        status: Option<&str>,
        activity: Option<&str>,
    ) {
        let _ = self.global_events_tx.send(json!({
            "type": "delegation_updated",
            "parent_session_id": parent_session_id,
            "sub_session_id": sub_session_id,
            "delegation_id": delegation_id,
            "status": status,
            "activity": activity,
            "source": "rust-native",
        }));
    }

    pub async fn get_sub_session_live_status(&self, sub_session_id: &str) -> Option<Value> {
        let sid = sub_session_id.trim();
        if sid.is_empty() {
            return None;
        }
        let live_opt = self.live.lock().await.get(sid).cloned();
        if let Some(live) = live_opt {
            let st = live.state.lock().await;
            let is_running = st
                .active_turn
                .as_ref()
                .map(|h| !h.is_finished())
                .unwrap_or(false)
                || st.record.status.eq_ignore_ascii_case("RUNNING");
            let model = extract_model_label_from_config(&st.record.config_options);
            let active_tool_title = st
                .tool_calls
                .values()
                .filter(|tc| {
                    matches!(
                        tc.get("status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_ascii_lowercase()
                            .as_str(),
                        "in_progress" | "running" | "pending"
                    )
                })
                .filter_map(|tc| tc.get("title").and_then(|v| v.as_str()))
                .last()
                .map(|t| format!("正在执行：{}", truncate_activity_text(t, 88)));
            let current_activity = if is_running {
                active_tool_title
                    .or_else(|| {
                        let s = truncate_activity_text(&st.msg_buf, 88);
                        if s.is_empty() {
                            None
                        } else {
                            Some(format!("正在输出：{}", s))
                        }
                    })
                    .or_else(|| {
                        let s = truncate_activity_text(&st.thought_buf, 88);
                        if s.is_empty() {
                            None
                        } else {
                            Some(format!("思考中：{}", s))
                        }
                    })
            } else {
                None
            };
            return Some(json!({
                "session_id": st.record.session_id,
                "provider_id": st.record.provider_id,
                "model": model,
                "status": st.record.status,
                "is_live": true,
                "is_running": is_running,
                "current_activity": current_activity,
                "usage": st.record.usage,
            }));
        }
        let rec = store::get_supervisor_session(&self.data_dir, sid)
            .ok()
            .flatten()?;
        let model = extract_model_label_from_config(&rec.config_options);
        Some(json!({
            "session_id": rec.session_id,
            "provider_id": rec.provider_id,
            "model": model,
            "status": rec.status,
            "is_live": false,
            "is_running": false,
            "current_activity": Value::Null,
            "usage": rec.usage,
        }))
    }

    pub async fn get_session_config_options(&self, session_id: &str) -> Option<Value> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return None;
        }
        let live_opt = self.live.lock().await.get(sid).cloned();
        if let Some(live) = live_opt {
            let st = live.state.lock().await;
            return Some(st.record.config_options.clone());
        }
        store::get_supervisor_session(&self.data_dir, sid)
            .ok()
            .flatten()
            .map(|r| r.config_options)
    }

    pub async fn steer_queued_prompt(
        &self,
        session_id: &str,
        queue_id: &str,
    ) -> Result<Value, SupervisorError> {
        let live = self
            .live
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                SupervisorError::not_found(format!(
                    "Supervisor session '{}' is not active/connected",
                    session_id
                ))
            })?;
        let item = {
            let mut st = live.state.lock().await;
            let Some(idx) = st.prompt_queue.iter().position(|q| q.id == queue_id) else {
                return Err(SupervisorError::not_found(
                    "Queued prompt not found or already dispatched",
                ));
            };
            let removed = st.prompt_queue.remove(idx).expect("checked index");
            st.queue_rev = st.queue_rev.saturating_add(1);
            let remaining = st.prompt_queue.len();
            let snapshot = Self::serialize_queued_prompts(&st.prompt_queue);
            let queue_rev = st.queue_rev;
            self.persist_and_emit(
                &live,
                &st.record,
                "prompt_dequeued",
                json!({
                    "queue_id": removed.id,
                    "remaining_queue": remaining,
                    "queued_prompts": snapshot,
                    "queue_rev": queue_rev,
                    "steered": true,
                }),
            );
            removed
        };
        self.send_prompt_with_mode(
            session_id,
            &item.text,
            item.step_id.as_deref(),
            item.refresh_snapshot,
            &item.attachments,
            Some("steer"),
        )
        .await
    }

    pub async fn remove_queued_prompt(
        &self,
        session_id: &str,
        queue_id: &str,
    ) -> Result<Value, SupervisorError> {
        let live = self
            .live
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                SupervisorError::not_found(format!(
                    "Supervisor session '{}' is not active/connected",
                    session_id
                ))
            })?;
        let mut st = live.state.lock().await;
        let Some(idx) = st.prompt_queue.iter().position(|q| q.id == queue_id) else {
            return Err(SupervisorError::not_found(
                "Queued prompt not found or already dispatched",
            ));
        };
        let removed = st.prompt_queue.remove(idx).expect("checked index");
        st.queue_rev = st.queue_rev.saturating_add(1);
        let queued_count = st.prompt_queue.len();
        let snapshot = Self::serialize_queued_prompts(&st.prompt_queue);
        let queue_rev = st.queue_rev;
        self.persist_and_emit(
            &live,
            &st.record,
            "prompt_queue_removed",
            json!({
                "queue_id": removed.id,
                "queued_count": queued_count,
                "queued_prompts": snapshot,
                "queue_rev": queue_rev,
            }),
        );
        Ok(Self::serialize_session(&st.record, Some(&live), Some(&st)))
    }

    pub async fn emit_delegation_trace(&self, parent_session_id: &str, payload: Value) {
        let live_opt = self.live.lock().await.get(parent_session_id).cloned();
        if let Some(live) = live_opt {
            let st = live.state.lock().await;
            self.persist_and_emit(&live, &st.record, "delegation_event", payload.clone());
        } else if let Ok(Some(rec)) =
            store::get_supervisor_session(&self.data_dir, parent_session_id)
        {
            let _ = store::append_supervisor_event(
                &self.data_dir,
                &rec.session_id,
                rec.run_id.as_deref(),
                rec.step_id.as_deref(),
                "delegation_event",
                &payload,
            );
        }
        self.publish_delegation_updated(
            Some(parent_session_id),
            payload.get("sub_session_id").and_then(|v| v.as_str()),
            payload.get("delegation_id").and_then(|v| v.as_str()),
            payload.get("status").and_then(|v| v.as_str()),
            payload.get("prompt_preview").and_then(|v| v.as_str()),
        );
    }

    pub async fn create_thread_session(
        &self,
        opts: CreateThreadOpts,
    ) -> Result<Value, SupervisorError> {
        let policy = opts
            .permission_policy
            .unwrap_or_else(|| "ask_all".to_string());
        if !VALID_PERMISSION_POLICIES.contains(&policy.as_str()) {
            return Err(SupervisorError::bad_request(format!(
                "Invalid permission_policy: {}",
                policy
            )));
        }
        let mode = opts.supervision_mode.unwrap_or_else(|| "dev".to_string());
        if mode != "triage" && mode != "dev" {
            return Err(SupervisorError::bad_request(format!(
                "Invalid supervision_mode: {}",
                mode
            )));
        }
        let policy = cap_permission_for_supervision_mode(&mode, &policy);
        let scope_kind = opts.scope_kind.unwrap_or_else(|| "thread".to_string());
        if scope_kind != "thread"
            && scope_kind != "bot"
            && scope_kind != "copilot"
            && scope_kind != "run_supervisor"
            && scope_kind != "side_question"
        {
            return Err(SupervisorError::bad_request(format!(
                "Invalid scope_kind: {}",
                scope_kind
            )));
        }

        let mut cwd = opts.cwd.filter(|s| !s.trim().is_empty());
        let worktree_path = opts
            .worktree_path
            .filter(|s| !s.trim().is_empty())
            .map(|w| {
                let p = PathBuf::from(&w);
                norm_slash(&fs::canonicalize(&p).unwrap_or(p))
            });

        if let Some(pid) = opts.project_id.as_deref().filter(|s| !s.trim().is_empty()) {
            let proj_val = store::list_projects(&self.data_dir);
            let found = proj_val
                .get("projects")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.iter().find(|p| p.get("id").and_then(|i| i.as_str()) == Some(pid)));
            let Some(proj) = found else {
                return Err(SupervisorError::not_found(format!(
                    "Project not found: {}",
                    pid
                )));
            };
            if cwd.is_none() {
                cwd = proj.get("path").and_then(|v| v.as_str()).map(String::from);
            }
        }

        let provider_id = self.resolve_default_provider(opts.provider_id.as_deref())?;
        let spec = self.find_provider_spec(&provider_id)?;

        let eff_path_raw = worktree_path
            .as_deref()
            .or(cwd.as_deref())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.data_dir.clone());
        let effective_cwd = if eff_path_raw.is_dir() {
            fs::canonicalize(&eff_path_raw).unwrap_or(eff_path_raw)
        } else {
            self.data_dir.clone()
        };
        let cwd_norm = norm_slash(&effective_cwd);
        let session_id = opts
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("thr_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
        let explicit_title = opts
            .title
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let auto_title_enabled = scope_kind == "thread"
            && (opts.auto_title.unwrap_or(false) || explicit_title.is_none());
        let title = explicit_title.unwrap_or_else(|| format!("{}:{}", scope_kind, provider_id));
        let now = now_iso_utc();

        let mut record = SupervisorSessionRow {
            session_id: session_id.clone(),
            run_id: None,
            step_id: None,
            scope_kind: scope_kind.clone(),
            title: title.clone(),
            project_id: opts.project_id.clone().filter(|s| !s.trim().is_empty()),
            cwd: Some(cwd_norm.clone()),
            worktree_path: worktree_path.clone(),
            provider_id: provider_id.clone(),
            acp_session_id: None,
            status: "CONNECTING".to_string(),
            permission_policy: policy,
            supervision_mode: mode.clone(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: now.clone(),
            updated_at: now,
            closed_at: None,
        };
        store::save_supervisor_session(&self.data_dir, &mut record)
            .map_err(SupervisorError::internal)?;

        let has_workspace_binding = record.project_id.is_some()
            || cwd.is_some()
            || worktree_path.is_some();
        let mem_query = format!(
            "{} {}",
            title.trim(),
            opts.initial_prompt.as_deref().unwrap_or("").trim()
        )
        .chars()
        .take(360)
        .collect::<String>();
        let mem_block = if opts.inject_memory.unwrap_or(true) {
            crate::memory::build_memory_preamble(
                &self.data_dir,
                record.project_id.as_deref(),
                mem_query.trim(),
                8,
                2400,
            )
        } else {
            String::new()
        };
        let is_en = crate::settings::is_english_locale(&self.data_dir);
        // Cache-First Preamble Layering:
        // 1) Stable static prefix (role, workspace, project rules, sorted disabled skills) stays first
        //    so prompt-cache prefixes remain invariant across turns and sibling sessions.
        // 2) Dynamic context (per-session title, memory bank, live workspace snapshot) is appended
        //    strictly AFTER the boundary.
        let (mut preamble, project_cfg) = self.build_static_and_project_preamble(
            &record,
            &effective_cwd,
            has_workspace_binding,
            opts.extra_preamble.as_deref(),
        );

        let mut dynamic_sections: Vec<String> = Vec::new();
        if !title.trim().is_empty() {
            dynamic_sections.push(if is_en {
                format!("Session title: {}", title.trim())
            } else {
                format!("会话标题：{}", title.trim())
            });
        }
        if !mem_block.is_empty() {
            dynamic_sections.push(mem_block);
        }
        if has_workspace_binding {
            let ws_snapshot = build_workspace_snapshot(&effective_cwd);
            if !ws_snapshot.is_empty() {
                let gate = PrivacyGate::from_data_dir(&self.data_dir).with_source("工作区上下文");
                dynamic_sections.push(gate.sanitize_text(&ws_snapshot));
            }
        }
        if !dynamic_sections.is_empty() {
            preamble.push_str("\n\n<!-- DYNAMIC_CONTEXT_BOUNDARY -->\n");
            preamble.push_str(&dynamic_sections.join("\n\n"));
        }

        let conn = match self.acquire_connection(&spec, &mode).await {
            Ok(c) => c,
            Err(e) => {
                record.status = "ERROR".to_string();
                record.error = Some(e.message.clone());
                let _ = store::save_supervisor_session(&self.data_dir, &mut record);
                self.publish_global_status(&record);
                return Err(e);
            }
        };

        let mut merged_disabled_mcp: HashSet<String> = opts
            .disabled_mcp_servers
            .as_ref()
            .map(|v| {
                v.iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        if let Some(ref pcfg) = project_cfg {
            if let Some(arr) = pcfg.get("disabled_mcp_servers").and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        merged_disabled_mcp.insert(s.to_string());
                    }
                }
            }
        }
        let disabled_mcp_set: Option<HashSet<String>> = if merged_disabled_mcp.is_empty() {
            None
        } else {
            Some(merged_disabled_mcp)
        };
        let mcp_servers = if spec.pass_mcp_servers && !spec.is_builtin_mock {
            self.build_mcp_servers_with_packs(
                Some(&effective_cwd),
                &mode,
                disabled_mcp_set.as_ref(),
                Some(&record.session_id),
                Some(&spec.provider_id),
                &opts.tool_packs,
                &opts.allowed_tools,
            )
            .await
        } else {
            json!([])
        };
        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));
        let new_res = match conn
            .client
            .new_session(&effective_cwd, mcp_servers.clone(), timeout)
            .await
        {
            Ok(r) => r,
            Err(err) => {
                record.status = "ERROR".to_string();
                record.error = Some(err.message.clone());
                let _ = store::save_supervisor_session(&self.data_dir, &mut record);
                self.publish_global_status(&record);
                if !conn.multiplex {
                    conn.client.close().await;
                }
                return Err(SupervisorError::from_acp(
                    &format!("Failed to start thread session with '{}'", provider_id),
                    err,
                ));
            }
        };

        let acp_sid = new_res
            .get("sessionId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        record.acp_session_id = if acp_sid.is_empty() {
            None
        } else {
            Some(acp_sid.clone())
        };
        record.agent_info = conn.client.agent_info().await;
        record.config_options = new_res
            .get("configOptions")
            .filter(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| json!([]));
        Self::save_provider_config_cache(&self.data_dir, &record.provider_id, &record.config_options);
        record.status = "READY".to_string();
        record.error = None;
        store::save_supervisor_session(&self.data_dir, &mut record)
            .map_err(SupervisorError::internal)?;

        let (stream_tx, _) = broadcast::channel(512);
        let live = Arc::new(LiveSession {
            conn: Arc::clone(&conn),
            stream_tx,
            state: Mutex::new(LiveSessionState {
                record: record.clone(),
                context_preamble: preamble,
                context_sent: false,
                thought_buf: String::new(),
                thought_started_at: None,
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                turn_started_at: None,
                speed_meter: ActiveStreamSpeedMeter::default(),
                prev_turn_usage_snapshot: None,
                native_slash_commands: Vec::new(),
                native_compacting: false,
                internal_capture_active: false,
                internal_capture_buf: String::new(),
                compaction_summary_buf: String::new(),
                compaction_before_tokens: None,
                pending_explicit_native_compact: None,
                last_context_peak_tokens: 0,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
                last_activity: Instant::now(),
                auto_title_enabled,
                title_manually_set: false,
                title_ai_generated: false,
                title_auto_in_flight: false,
                first_user_prompt: String::new(),
                last_assistant_reply: String::new(),
                last_turn_rationale: None,
                prompt_queue: VecDeque::new(),
                queue_rev: 0,
                steering_in_flight: false,
            }),
        });
        if !acp_sid.is_empty() {
            conn.acp_to_sup
                .lock()
                .await
                .insert(acp_sid, session_id.clone());
        }
        self.live.lock().await.insert(session_id.clone(), Arc::clone(&live));

        let mcp_names: Vec<String> = mcp_servers
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| m.get("name").and_then(|n| n.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        self.persist_and_emit(
            &live,
            &record,
            "system_context",
            json!({
                "scope_kind": scope_kind,
                "title": record.title,
                "project_id": record.project_id,
                "cwd": record.cwd,
                "worktree_path": record.worktree_path,
                "privacy_gate": true,
                "supervision_mode": mode,
                "pooled_connection": conn.multiplex,
                "mcp_attached": mcp_names,
                "engine": "rust-native",
            }),
        );
        self.publish_global_status(&record);

        // Apply any pre-selected config overrides (model / mode / reasoning_effort) BEFORE Turn 1.
        // Order `model` first so model-dependent options (e.g. reasoning effort) apply against the target model.
        if !opts.config_overrides.is_empty() {
            let mut ordered: Vec<(String, String)> = opts
                .config_overrides
                .into_iter()
                .filter_map(|(k, v)| {
                    let ck = k.trim().to_string();
                    let cv = v.trim().to_string();
                    if ck.is_empty() || cv.is_empty() {
                        None
                    } else {
                        Some((ck, cv))
                    }
                })
                .collect();
            ordered.sort_by(|(ka, _), (kb, _)| {
                let rank = |k: &str| -> u8 {
                    if k.eq_ignore_ascii_case("model") {
                        0
                    } else if k.eq_ignore_ascii_case("mode") {
                        1
                    } else if k.to_ascii_lowercase().contains("effort")
                        || k.to_ascii_lowercase().contains("thought")
                    {
                        2
                    } else {
                        3
                    }
                };
                rank(ka).cmp(&rank(kb)).then_with(|| ka.cmp(kb))
            });
            for (cid, val) in ordered {
                if let Err(err) = self.set_config_option(&session_id, &cid, &val).await {
                    crate::settings::append_log_entry(
                        &self.data_dir,
                        "WARNING",
                        "workflow.supervisor",
                        &format!(
                            "Ignored pre-selected config override {}={} on {}: {}",
                            cid, val, session_id, err.message
                        ),
                    );
                }
            }
        }

        let has_init_prompt = opts
            .initial_prompt
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if has_init_prompt || !opts.attachments.is_empty() {
            let init_text = opts.initial_prompt.unwrap_or_default();
            let _ = self
                .send_prompt_with_attachments(
                    &session_id,
                    &init_text,
                    None,
                    false,
                    &opts.attachments,
                )
                .await?;
        }
        self.get_session_detail(&session_id).await
    }

    pub async fn list_threads(
        &self,
        scope_kind: Option<&str>,
        project_id: Option<&str>,
        limit: usize,
    ) -> Result<Value, SupervisorError> {
        let dir = self.data_dir.clone();
        let sc = scope_kind.map(String::from);
        let pid = project_id.map(String::from);
        let rows = tokio::task::spawn_blocking(move || {
            store::list_supervisor_sessions(&dir, sc.as_deref(), pid.as_deref(), limit)
        })
        .await
        .map_err(|e| SupervisorError::internal(format!("list_threads join error: {}", e)))?
        .map_err(SupervisorError::internal)?;
        let live_map = self.live.lock().await.clone();
        let mut out = Vec::with_capacity(rows.len());
        for mut rec in rows {
            if let Some(live) = live_map.get(&rec.session_id) {
                let st = live.state.lock().await;
                out.push(Self::serialize_session(&st.record, Some(live), Some(&st)));
            } else {
                if rec.status != "CLOSED" && rec.status != "ERROR" {
                    rec.status = "CLOSED".to_string();
                }
                out.push(Self::serialize_session(&rec, None, None));
            }
        }
        Ok(json!({ "threads": out, "_engine": "rust-native" }))
    }

    pub async fn get_session_detail(&self, session_id: &str) -> Result<Value, SupervisorError> {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        let (events, total_events, has_more_earlier) =
            store::list_latest_supervisor_events(&self.data_dir, session_id, 1200)
                .map_err(SupervisorError::internal)?;
        if let Some(live) = live_opt {
            let mut st = live.state.lock().await;
            let mut next = st.record.usage.as_object().cloned().unwrap_or_default();
            if enrich_dsh_projcache_usage(
                &mut next,
                &st.record.provider_id,
                st.record.acp_session_id.as_deref(),
            ) {
                st.record.usage = Value::Object(next);
                let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
            }
            return Ok(json!({
                "session": Self::serialize_session(&st.record, Some(&live), Some(&st)),
                "events": events,
                "total_events": total_events,
                "has_more_earlier": has_more_earlier,
                "live_thought": st.thought_buf,
                "live_message": st.msg_buf,
                "_engine": "rust-native",
            }));
        }
        let Some(mut rec) = store::get_supervisor_session(&self.data_dir, session_id)
            .map_err(SupervisorError::internal)?
        else {
            return Err(SupervisorError::not_found(format!(
                "Supervisor session not found: {}",
                session_id
            )));
        };
        if rec.status != "CLOSED" && rec.status != "ERROR" {
            rec.status = "CLOSED".to_string();
        }
        let mut next = rec.usage.as_object().cloned().unwrap_or_default();
        if enrich_dsh_projcache_usage(
            &mut next,
            &rec.provider_id,
            rec.acp_session_id.as_deref(),
        ) {
            rec.usage = Value::Object(next);
            let _ = store::save_supervisor_session(&self.data_dir, &mut rec);
        }
        Ok(json!({
            "session": Self::serialize_session(&rec, None, None),
            "events": events,
            "total_events": total_events,
            "has_more_earlier": has_more_earlier,
            "live_thought": "",
            "live_message": "",
            "_engine": "rust-native",
        }))
    }

    pub fn list_earlier_events(
        &self,
        session_id: &str,
        before_seq: i64,
        limit: usize,
    ) -> Result<Value, SupervisorError> {
        let (events, has_more) =
            store::list_supervisor_events_before(&self.data_dir, session_id, before_seq, limit)
                .map_err(SupervisorError::internal)?;
        Ok(json!({
            "events": events,
            "has_more_earlier": has_more,
        }))
    }

    /// Builds a structured, PrivacyGate-sanitized Semantic Compaction packet from persisted
    /// SQLite history (`Goal / Decisions & Outcomes / Touched Files / Recent Turns`) for
    /// mid-session compaction, ACP switching, worktree switching, or `fresh_continuation` resumes.
    #[cfg(test)]
    pub(super) fn build_structured_compaction_packet(
        &self,
        rec: &SupervisorSessionRow,
        effective_cwd: &Path,
        from_provider: Option<&str>,
        keep_recent_turns: usize,
        operator_note: Option<&str>,
    ) -> (String, usize, usize, usize, Vec<String>, String) {
        let pkt = self.build_compaction_packet_ex(
            rec,
            effective_cwd,
            from_provider,
            keep_recent_turns,
            operator_note,
            None,
        );
        (
            pkt.preamble,
            pkt.before_turns,
            pkt.omitted_items,
            pkt.compacted_chars,
            pkt.touched_files,
            pkt.summary_preview,
        )
    }

    pub(super) fn build_compaction_packet_ex(
        &self,
        rec: &SupervisorSessionRow,
        effective_cwd: &Path,
        from_provider: Option<&str>,
        keep_recent_turns: usize,
        operator_note: Option<&str>,
        llm_handoff_summary: Option<&str>,
    ) -> CompactionPacket {
        let base_header = match from_provider {
            Some(prev) => format!(
                "你正在接力 Personal AI Workbench 的进行中会话（scope={}，title={}，由 `{}` 切换至 `{}`）。\n工作目录：`{}`。",
                rec.scope_kind,
                rec.title,
                prev,
                rec.provider_id,
                norm_slash(effective_cwd)
            ),
            None => format!(
                "你正在继续 Personal AI Workbench 的日常会话（scope={}，title={}）。\n工作目录：`{}`。",
                rec.scope_kind,
                rec.title,
                norm_slash(effective_cwd)
            ),
        };

        let mut static_prefix = base_header;
        if rec.supervision_mode == "triage" {
            static_prefix.push_str(
                "\n\n【只读 Triage 模式硬约束】\n当前会话已锁定为只读 `triage` 模式：严禁写入、修改、删除文件或执行命令。",
            );
        }
        let _ = self.append_project_rules_and_disabled_skills(&mut static_prefix, rec);

        let (events, _, has_more_earlier) =
            store::list_latest_supervisor_events(&self.data_dir, &rec.session_id, 600)
                .unwrap_or_default();

        let gate = PrivacyGate::from_data_dir(&self.data_dir).with_source("语义上下文压实");
        let mut user_turns: Vec<String> = Vec::new();
        let mut assistant_turns: Vec<String> = Vec::new();
        let mut touched_files: Vec<String> = Vec::new();
        let mut verified_outcomes: Vec<String> = Vec::new();
        let mut items: Vec<(String, String)> = Vec::new();
        let mut pending_tools: Vec<(String, String)> = Vec::new();

        // Respect the latest compaction boundary ONLY when that boundary actually carries
        // preserved context (`session_compacted` archived to Memory Bank, or `native_compacted`
        // with a non-empty engine summary). Silent native `/compact` or `detected_drop` events
        // without a summary must NOT discard pre-compaction facts when rebuilding a fresh session.
        let mut boundary_idx: Option<usize> = None;
        let mut boundary_summary: Option<String> = None;
        for (idx, ev) in events.iter().enumerate() {
            if ev.kind == "session_compacted" {
                boundary_idx = Some(idx);
                if let Some(s) = ev
                    .payload
                    .get("handoff_summary")
                    .or_else(|| ev.payload.get("summary"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    boundary_summary = Some(s.to_string());
                }
            } else if ev.kind == "native_compacted" {
                if let Some(s) = ev
                    .payload
                    .get("handoff_summary")
                    .or_else(|| ev.payload.get("summary"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| s.chars().count() >= 20)
                {
                    boundary_idx = Some(idx);
                    boundary_summary = Some(s.to_string());
                }
            }
        }
        let active_events = match boundary_idx {
            Some(idx) => &events[idx + 1..],
            None => &events[..],
        };

        for ev in active_events {
            match ev.kind.as_str() {
                "user_message" => {
                    flush_handoff_tools(&mut pending_tools, &mut items);
                    let txt = ev.payload.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let lower_cmd = txt.to_ascii_lowercase();
                    if !txt.is_empty()
                        && lower_cmd != "/compact"
                        && !lower_cmd.starts_with("/compact ")
                    {
                        let safe = gate.sanitize_text(txt);
                        user_turns.push(safe.clone());
                        let clipped: String = safe.chars().take(1800).collect();
                        items.push(("操作员".to_string(), clipped));
                    }
                }
                "assistant_message" => {
                    flush_handoff_tools(&mut pending_tools, &mut items);
                    let txt = ev.payload.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !txt.is_empty() {
                        let safe = gate.sanitize_text(txt);
                        assistant_turns.push(safe.clone());
                        let clipped: String = safe.chars().take(2600).collect();
                        items.push(("助手".to_string(), clipped));
                    }
                }
                "tool_call" => {
                    let title = ev.payload.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !title.is_empty() {
                        pending_tools.push(summarize_handoff_tool_event(&ev.payload));
                        let raw_input = ev.payload.get("raw_input").or_else(|| ev.payload.get("rawInput"));
                        if let Some(ri) = raw_input {
                            for p in crate::supervisor::permissions::extract_candidate_paths(ri) {
                                let clean_p = gate.sanitize_text(&p);
                                if !clean_p.is_empty() {
                                    // Recency-ordered LRU: move re-touched paths to the tail so
                                    // long threads always retain the most recently active files.
                                    if let Some(pos) = touched_files.iter().position(|x| x == &clean_p) {
                                        touched_files.remove(pos);
                                    }
                                    touched_files.push(clean_p);
                                }
                            }
                        }
                        let st = ev.payload.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        if matches!(st, "completed" | "failed")
                            && (title.contains("check") || title.contains("test") || title.contains("build"))
                        {
                            let entry = format!("[{}] {}", st, gate.sanitize_text(title));
                            if let Some(pos) = verified_outcomes.iter().position(|x| x == &entry) {
                                verified_outcomes.remove(pos);
                            }
                            verified_outcomes.push(entry);
                        }
                    }
                }
                "hook_verification" | "auto_review_result" => {
                    if let Some(sum) = ev.payload.get("summary").and_then(|v| v.as_str()) {
                        let trimmed = sum.trim();
                        if !trimmed.is_empty() {
                            let entry = gate.sanitize_text(trimmed);
                            if let Some(pos) = verified_outcomes.iter().position(|x| x == &entry) {
                                verified_outcomes.remove(pos);
                            }
                            verified_outcomes.push(entry);
                        }
                    }
                }
                _ => {}
            }
        }
        flush_handoff_tools(&mut pending_tools, &mut items);

        // Keep the most recent 24 files & 8 verified outcomes (newest-first for high-signal recall)
        if touched_files.len() > MAX_COMPACTION_TOUCHED_FILES {
            let drop_n = touched_files.len() - MAX_COMPACTION_TOUCHED_FILES;
            touched_files.drain(0..drop_n);
        }
        touched_files.reverse();
        if verified_outcomes.len() > 8 {
            let drop_n = verified_outcomes.len() - 8;
            verified_outcomes.drain(0..drop_n);
        }
        verified_outcomes.reverse();

        // Tool-heavy long threads can easily pack 600 raw events into 1-3 turns; supplement
        // from message-only SQL query so decisions and recent dialogue remain intact.
        let min_msg_target = (keep_recent_turns.clamp(1, 12) * 2).max(8);
        if has_more_earlier && (user_turns.len() + assistant_turns.len()) < min_msg_target {
            if let Ok(msg_evs) =
                store::list_recent_supervisor_message_events(&self.data_dir, &rec.session_id, 120)
            {
                if msg_evs.len() > user_turns.len() + assistant_turns.len() {
                    user_turns.clear();
                    assistant_turns.clear();
                    items.clear();
                    for ev in &msg_evs {
                        let txt = ev
                            .payload
                            .get("text")
                            .or_else(|| ev.payload.get("content"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim();
                        if txt.is_empty() {
                            continue;
                        }
                        let safe = gate.sanitize_text(txt);
                        if ev.kind == "user_message" {
                            user_turns.push(safe.clone());
                            items.push(("操作员".to_string(), safe.chars().take(900).collect()));
                        } else {
                            assistant_turns.push(safe.clone());
                            items.push(("助手".to_string(), safe.chars().take(1200).collect()));
                        }
                    }
                }
            }
        }

        let earliest_goal_opt = store::find_first_substantive_user_goal(&self.data_dir, &rec.session_id)
            .map(|g| gate.sanitize_text(&g));
        let query_hint = format!(
            "{} {} {}",
            rec.title.trim(),
            earliest_goal_opt.as_deref().unwrap_or(""),
            user_turns.last().map(String::as_str).unwrap_or("")
        )
        .chars()
        .take(360)
        .collect::<String>();
        let mem_block = crate::memory::build_memory_preamble(
            &self.data_dir,
            rec.project_id.as_deref(),
            query_hint.trim(),
            8,
            2200,
        );

        let sanitized_llm_summary = llm_handoff_summary
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| gate.sanitize_text(s).chars().take(8000).collect::<String>());

        if items.is_empty() && sanitized_llm_summary.is_none() {
            let mut empty_pkt = static_prefix;
            if !mem_block.is_empty() {
                empty_pkt.push_str("\n<!-- DYNAMIC_CONTEXT_BOUNDARY -->\n");
                empty_pkt.push_str(&mem_block);
            }
            return CompactionPacket {
                preamble: empty_pkt,
                handoff_summary: None,
                before_turns: 0,
                omitted_items: 0,
                compacted_chars: 0,
                touched_files: Vec::new(),
                summary_preview: String::new(),
            };
        }

        let mut decisions: Vec<String> = Vec::new();
        for reply in assistant_turns.iter().rev() {
            for line in reply.lines() {
                let t = line.trim().trim_start_matches(['-', '*', '>', '•', ' ']);
                let low = t.to_ascii_lowercase();
                if t.chars().count() >= 10
                    && (t.contains("决定")
                        || t.contains("结论")
                        || t.contains("已修复")
                        || t.contains("已完成")
                        || t.contains("根因")
                        || low.contains("fixed")
                        || low.contains("decision:")
                        || low.contains("root cause"))
                {
                    let clipped: String = t.chars().take(180).collect();
                    if !decisions.contains(&clipped) {
                        decisions.push(clipped);
                        if decisions.len() >= 8 {
                            break;
                        }
                    }
                }
            }
            if decisions.len() >= 8 {
                break;
            }
        }

        let goal_text: String = earliest_goal_opt
            .or_else(|| user_turns.first().cloned())
            .map(|s| s.chars().take(420).collect())
            .unwrap_or_default();
        let keep_items = (keep_recent_turns.clamp(1, 12) * 3).max(4);
        let tail_start = items.len().saturating_sub(keep_items);
        let omitted = tail_start;

        // Build the pure semantic snapshot body separately from `static_prefix` and `mem_block`
        // so Memory Bank archival persists the actual compacted knowledge instead of static rules.
        let mut snapshot_head = String::new();
        if let Some(ref model_summary) = sanitized_llm_summary {
            snapshot_head.push_str("[历史上下文·高保真交接摘要]\n");
            if let Some(note) = operator_note.map(str::trim).filter(|s| !s.is_empty()) {
                snapshot_head.push_str(&format!("压实备注：{}\n", gate.sanitize_text(note)));
            }
            snapshot_head.push_str(model_summary);
            snapshot_head.push('\n');
            if !touched_files.is_empty() {
                snapshot_head.push_str(&format!(
                    "\n最近涉及文件（按近期活跃排序）：{}\n",
                    touched_files.join(", ")
                ));
            }
            if !verified_outcomes.is_empty() {
                snapshot_head.push_str(&format!(
                    "已验证检查：{}\n",
                    verified_outcomes.join("；")
                ));
            }
        } else {
            snapshot_head.push_str("[历史上下文·语义压实快照]\n");
            if !goal_text.is_empty() && (omitted > 0 || has_more_earlier) {
                snapshot_head.push_str(&format!("核心目标：{}\n", goal_text.replace('\n', " ")));
            }
            if let Some(note) = operator_note.map(str::trim).filter(|s| !s.is_empty()) {
                snapshot_head.push_str(&format!("压实备注：{}\n", gate.sanitize_text(note)));
            }
            if let Some(bsum) = boundary_summary.as_deref() {
                snapshot_head.push_str(&format!("上一次压实摘要：{}\n", gate.sanitize_text(bsum)));
            }
            if !decisions.is_empty() {
                snapshot_head.push_str(&format!("关键决策：{}\n", decisions.join("；")));
            }
            if !touched_files.is_empty() {
                snapshot_head.push_str(&format!("涉及文件：{}\n", touched_files.join(", ")));
            }
            if !verified_outcomes.is_empty() {
                snapshot_head.push_str(&format!("已验证检查：{}\n", verified_outcomes.join("；")));
            }
        }

        let mut packet = String::new();
        packet.push_str(&static_prefix);
        packet.push_str("\n<!-- DYNAMIC_CONTEXT_BOUNDARY -->\n");
        if !mem_block.is_empty() {
            packet.push_str(&mem_block);
            packet.push_str("\n\n");
        }
        packet.push_str(&snapshot_head);

        // Select recent records newest-first within budget so the latest dialogue turns are
        // never dropped when earlier kept turns are verbose.
        let mut kept_lines_rev: Vec<String> = Vec::new();
        let mut used_chars = packet.chars().count();
        let max_packet_chars = HANDOFF_MAX_CHARS.max(used_chars + 4000);
        for (role, body) in items.iter().skip(tail_start).rev() {
            let line = format!("【{}】{}", role, body);
            let len = line.chars().count() + 1;
            if used_chars + len > max_packet_chars && !kept_lines_rev.is_empty() {
                break;
            }
            used_chars += len;
            kept_lines_rev.push(line);
        }
        kept_lines_rev.reverse();
        let kept_lines = kept_lines_rev;
        let effective_omitted = items.len().saturating_sub(kept_lines.len());
        if !kept_lines.is_empty() {
            if effective_omitted > 0 {
                packet.push_str(&format!(
                    "\n... [已压实此前 {} 条较早记录，以下保留最近 {} 条原文] ...\n",
                    effective_omitted,
                    kept_lines.len()
                ));
            } else if sanitized_llm_summary.is_some() {
                packet.push_str("\n[最近对话原文]\n");
            }
            packet.push_str(&kept_lines.join("\n"));
        }

        let inspectable_summary = if let Some(ref model_summary) = sanitized_llm_summary {
            Some(model_summary.chars().take(6000).collect::<String>())
        } else {
            let mut lines: Vec<String> = Vec::new();
            if !goal_text.is_empty() {
                lines.push(format!("- **核心目标**：{}", goal_text.replace('\n', " ")));
            }
            if let Some(note) = operator_note.map(str::trim).filter(|s| !s.is_empty()) {
                lines.push(format!("- **压实备注**：{}", gate.sanitize_text(note)));
            }
            if !decisions.is_empty() {
                lines.push(format!("- **关键决策**：{}", decisions.join("；")));
            }
            if !touched_files.is_empty() {
                lines.push(format!("- **最近涉及文件**：{}", touched_files.join(", ")));
            }
            if !verified_outcomes.is_empty() {
                lines.push(format!("- **已验证检查**：{}", verified_outcomes.join("；")));
            }
            if lines.is_empty() {
                None
            } else {
                Some(lines.join("\n").chars().take(2400).collect())
            }
        };

        let handoff_turns = user_turns.len();
        let chars = packet.chars().count();
        let summary_preview = if sanitized_llm_summary.is_some() {
            format!(
                "已压缩 {} 轮对话（提炼摘要、追踪 {} 个近期文件、保留最近 {} 条记录）",
                handoff_turns,
                touched_files.len(),
                kept_lines.len()
            )
        } else {
            format!(
                "已压缩 {} 轮对话（提炼 {} 条决策、{} 个涉及文件、保留最近 {} 条记录）",
                handoff_turns,
                decisions.len(),
                touched_files.len(),
                kept_lines.len()
            )
        };

        CompactionPacket {
            preamble: packet,
            handoff_summary: inspectable_summary,
            before_turns: handoff_turns,
            omitted_items: effective_omitted,
            compacted_chars: chars,
            touched_files,
            summary_preview,
        }
    }

    pub(super) fn build_handoff_context_preamble(
        &self,
        rec: &SupervisorSessionRow,
        effective_cwd: &Path,
        from_provider: Option<&str>,
    ) -> (String, usize, usize, usize) {
        let keep = crate::settings::load_context_compaction_config(&self.data_dir)
            .get("keep_recent_turns")
            .and_then(|v| v.as_u64())
            .unwrap_or(4) as usize;
        let pkt =
            self.build_compaction_packet_ex(rec, effective_cwd, from_provider, keep, None, None);
        (pkt.preamble, pkt.before_turns, pkt.omitted_items, pkt.compacted_chars)
    }

    fn build_handoff_summary_prompt(operator_note: Option<&str>) -> String {
        let mut p = String::from(
            "[wf_handoff_compact_v1]\n\
你正在执行一次内部上下文交接压实（类似原生 /compact）。我们即将开启一个干净的新会话来无缝继续当前任务。\n\
【硬性要求】\n\
1. 严禁调用任何工具、严禁读写文件或执行命令；只输出纯 Markdown 交接摘要。\n\
2. 保持与本会话一致的语言（中文会话用中文，英文会话用英文）。\n\
3. 省略寒暄与过程废话，保留所有不可丢弃的精确信息（文件路径、符号/函数名、配置项、数值、报错根因、已确认结论）。\n\
4. 请按以下结构输出（空节可省略，总长控制在 600~2200 字）：\n\
## 任务目标与当前阶段\n\
## 已确认事实与关键决策\n\
## 关键文件与变更\n\
## 验证状态与已知问题\n\
## 未完成事项与下一步\n\
## 用户偏好与硬约束\n",
        );
        if let Some(note) = operator_note.map(str::trim).filter(|s| !s.is_empty()) {
            p.push_str(&format!("\n【操作员额外保留重点】\n{}\n", note));
        }
        p
    }

    fn extract_config_selections(config_options: &Value) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let Some(arr) = config_options.as_array() else {
            return out;
        };
        for opt in arr {
            let Some(id) = opt
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(cur) = opt
                .get("currentValue")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            out.push((id.to_string(), cur.to_string()));
        }
        out
    }

    /// Semantically compacts a long-running conversation in place (`mode = "rebuild"`).
    pub async fn compact_session(
        &self,
        session_id: &str,
        keep_recent_turns: Option<usize>,
        operator_note: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        self.compact_session_with_mode(session_id, keep_recent_turns, operator_note, Some("rebuild"))
            .await
    }

    /// Compacts a session using:
    /// - `"auto"`: native ACP `/compact` when advertised by the live harness -> else high-fidelity
    ///   in-session model self-summary handoff (`"handoff"`) -> graceful fallback to `"rebuild"`.
    /// - `"native"`: engine-native `/compact` only.
    /// - `"handoff"`: high-fidelity in-session model self-summary + clean session rebuild (graceful
    ///   fallback to `"rebuild"` if offline or summarization fails).
    /// - `"rebuild"`: fast zero-LLM deterministic local compaction + clean session rebuild.
    pub async fn compact_session_with_mode(
        &self,
        session_id: &str,
        keep_recent_turns: Option<usize>,
        operator_note: Option<&str>,
        mode: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        let req_mode = match mode.unwrap_or("auto").trim().to_ascii_lowercase().as_str() {
            "native" => "native",
            "handoff" => "handoff",
            "rebuild" => "rebuild",
            _ => "auto",
        };
        let existing_live_opt = self.live.lock().await.get(session_id).cloned();

        let (supports_native, can_summarize_live, old_acp_sid_opt, live_turn_index) =
            if let Some(ref live) = existing_live_opt {
                let st = live.state.lock().await;
                if let Some(ref handle) = st.active_turn {
                    if !handle.is_finished() {
                        return Err(SupervisorError::bad_request(
                            "当前会话正在生成回复，请等待完成或先点击「打断」。",
                        ));
                    }
                }
                if st.native_compacting || st.internal_capture_active {
                    return Err(SupervisorError::bad_request(
                        "当前会话正在压缩上下文，请稍候完成。",
                    ));
                }
                let running = live.conn.client.is_running();
                let native = running
                    && st
                        .native_slash_commands
                        .iter()
                        .any(|c| c.eq_ignore_ascii_case("compact"));
                let sid_opt = st
                    .record
                    .acp_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let has_warm_ctx = st.context_sent
                    || (!st.context_preamble.contains("[历史上下文·语义压实快照]")
                        && !st.context_preamble.contains("[历史上下文·高保真交接摘要]"));
                let can_sum = running && sid_opt.is_some() && has_warm_ctx;
                (native, can_sum, sid_opt, st.turn_index)
            } else {
                (false, false, None, 0)
            };

        if req_mode == "native" && !supports_native {
            return Err(SupervisorError::bad_request(
                "当前引擎未声明 /compact 指令，请直接使用「压缩」功能",
            ));
        }

        if (req_mode == "native" || (req_mode == "auto" && supports_native)) && supports_native {
            let cmd_text = match operator_note.map(str::trim).filter(|s| !s.is_empty()) {
                Some(note) => format!("/compact {}", note),
                None => "/compact".to_string(),
            };
            if let Some(ref live) = existing_live_opt {
                let mut st = live.state.lock().await;
                let before_tok = effective_context_used(&st.record.usage).map(|(u, _)| u);
                st.native_compacting = true;
                st.compaction_summary_buf.clear();
                st.compaction_before_tokens = before_tok;
                st.pending_explicit_native_compact = Some(before_tok);
                let _ = live.stream_tx.send(json!({
                    "type": "compaction_state",
                    "status": "in_progress",
                    "stage": "native_compact",
                    "mode": "native_acp",
                    "before_tokens": before_tok,
                }));
            }
            if let Err(err) = self.send_prompt(session_id, &cmd_text, None, false).await {
                if let Some(ref live) = existing_live_opt {
                    let mut st = live.state.lock().await;
                    st.native_compacting = false;
                    st.compaction_before_tokens = None;
                    st.pending_explicit_native_compact = None;
                    let _ = live.stream_tx.send(json!({
                        "type": "compaction_state",
                        "status": "failed",
                    }));
                }
                return Err(err);
            }
            let mut detail = self.get_session_detail(session_id).await?;
            if let Some(obj) = detail.as_object_mut() {
                obj.insert(
                    "compaction".to_string(),
                    json!({
                        "ok": true,
                        "mode": "native_acp",
                        "summary": "已向底层 ACP 引擎发送原生 /compact 指令（保留原生会话状态与工具缓存）",
                    }),
                );
            }
            return Ok(detail);
        }

        let mut rec = if let Some(existing_live) = existing_live_opt.as_ref() {
            existing_live.state.lock().await.record.clone()
        } else {
            store::get_supervisor_session(&self.data_dir, session_id)
                .map_err(SupervisorError::internal)?
                .ok_or_else(|| {
                    SupervisorError::not_found(format!(
                        "Supervisor session not found: {}",
                        session_id
                    ))
                })?
        };

        let prev_before_tok = effective_context_used(&rec.usage).map(|(u, _)| u);
        let desired_configs = Self::extract_config_selections(&rec.config_options);

        let cfg_keep = crate::settings::load_context_compaction_config(&self.data_dir)
            .get("keep_recent_turns")
            .and_then(|v| v.as_u64())
            .unwrap_or(4) as usize;
        let eff_keep = keep_recent_turns.unwrap_or(cfg_keep).clamp(1, 12);

        let eff_raw = rec
            .worktree_path
            .as_deref()
            .or(rec.cwd.as_deref())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.data_dir.clone());
        let effective_cwd = if eff_raw.is_dir() {
            fs::canonicalize(&eff_raw).unwrap_or(eff_raw)
        } else {
            self.data_dir.clone()
        };

        let want_handoff = req_mode == "auto" || req_mode == "handoff";
        let mut llm_handoff_summary: Option<String> = None;
        let mut fallback_reason: Option<String> = None;

        // Pre-check whether there is substantive conversation to summarize before running a
        // warm-cache handoff turn on the active ACP session.
        let has_substantive_history = live_turn_index > 0 || {
            store::list_recent_supervisor_message_events(&self.data_dir, &rec.session_id, 4)
                .map(|v| !v.is_empty())
                .unwrap_or(false)
        };

        if want_handoff {
            if can_summarize_live && has_substantive_history {
                if let (Some(live), Some(old_acp_sid)) =
                    (existing_live_opt.as_ref(), old_acp_sid_opt.as_deref())
                {
                    {
                        let mut st = live.state.lock().await;
                        self.flush_buffers(live, &mut st);
                        st.native_compacting = true;
                        st.internal_capture_active = true;
                        st.internal_capture_buf.clear();
                        st.compaction_before_tokens = prev_before_tok;
                        let _ = live.stream_tx.send(json!({
                            "type": "compaction_state",
                            "status": "in_progress",
                            "stage": "summarizing",
                            "mode": "handoff",
                            "before_tokens": prev_before_tok,
                        }));
                    }

                    let handoff_prompt = Self::build_handoff_summary_prompt(operator_note);
                    let prompt_res = live
                        .conn
                        .client
                        .prompt(
                            old_acp_sid,
                            &handoff_prompt,
                            Some(Duration::from_secs(HANDOFF_SUMMARY_TIMEOUT_SECS)),
                        )
                        .await;

                    let (captured_raw, stop_cancelled) = {
                        let mut st = live.state.lock().await;
                        let buf = std::mem::take(&mut st.internal_capture_buf);
                        st.internal_capture_active = false;
                        st.native_compacting = false;
                        st.compaction_before_tokens = None;
                        let mut cancelled = false;
                        if let Ok(ref val) = prompt_res {
                            if let Some(usage_obj) = val.get("usage").filter(|v| v.is_object()) {
                                let mut next = st.record.usage.as_object().cloned().unwrap_or_default();
                                if merge_acp_usage_with_step_delta(
                                    &mut next,
                                    usage_obj,
                                    true,
                                    &mut st.prev_turn_usage_snapshot,
                                ) {
                                    st.record.usage = Value::Object(next);
                                }
                            }
                            let sr = val
                                .get("stopReason")
                                .and_then(|v| v.as_str())
                                .unwrap_or("end_turn")
                                .to_ascii_lowercase();
                            if sr.contains("cancel") || sr.contains("stop") || sr.contains("interrupt") {
                                cancelled = true;
                            }
                        }
                        rec = st.record.clone();
                        (buf, cancelled)
                    };

                    match prompt_res {
                        Ok(val) if !stop_cancelled => {
                            let direct_text = if !captured_raw.trim().is_empty() {
                                captured_raw
                            } else {
                                val.get("text")
                                    .or_else(|| val.get("content"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string()
                            };
                            let gate = PrivacyGate::from_data_dir(&self.data_dir)
                                .with_source("高保真上下文交接");
                            let cleaned = gate.sanitize_text(direct_text.trim());
                            if cleaned.chars().count() >= 60 {
                                llm_handoff_summary = Some(cleaned);
                            } else {
                                fallback_reason = Some(
                                    "模型未返回有效交接摘要，已自动回退本地结构化压实".to_string(),
                                );
                            }
                        }
                        Ok(_) => {
                            fallback_reason = Some(
                                "交接摘要生成被中断，已自动回退本地结构化压实".to_string(),
                            );
                        }
                        Err(e) => {
                            let _ = live.conn.client.cancel(old_acp_sid).await;
                            fallback_reason = Some(format!(
                                "模型摘要失败或超时（{}），已自动回退本地结构化压实",
                                e
                            ));
                        }
                    }
                }
            } else if !can_summarize_live {
                fallback_reason = Some("当前会话未处于活跃热缓存状态，已使用本地结构化压实".to_string());
            }
        }

        let effective_mode = if llm_handoff_summary.is_some() {
            "handoff"
        } else {
            "rebuild"
        };

        if let Some(ref live) = existing_live_opt {
            let _ = live.stream_tx.send(json!({
                "type": "compaction_state",
                "status": "in_progress",
                "stage": "rebuilding",
                "mode": effective_mode,
                "before_tokens": prev_before_tok,
            }));
        }

        // Compaction handoffs are strictly session-local and persisted in this session's
        // `session_compacted` event (`handoff_summary` + `touched_files`), keeping the
        // cross-session Memory Bank clean for explicit durable knowledge (`/memory` / `orlo_memory_save`).
        let pkt = self.build_compaction_packet_ex(
            &rec,
            &effective_cwd,
            None,
            eff_keep,
            operator_note,
            llm_handoff_summary.as_deref(),
        );

        let spec = match self.find_provider_spec(&rec.provider_id) {
            Ok(s) => s,
            Err(e) => {
                if let Some(ref live) = existing_live_opt {
                    let _ = live.stream_tx.send(json!({
                        "type": "compaction_state",
                        "status": "failed",
                    }));
                }
                return Err(e);
            }
        };
        let conn = match self.acquire_connection(&spec, &rec.supervision_mode).await {
            Ok(c) => c,
            Err(e) => {
                if let Some(ref live) = existing_live_opt {
                    let _ = live.stream_tx.send(json!({
                        "type": "compaction_state",
                        "status": "failed",
                    }));
                }
                return Err(e);
            }
        };
        let mcp_servers = if spec.pass_mcp_servers && !spec.is_builtin_mock {
            self.build_mcp_servers(
                Some(&effective_cwd),
                &rec.supervision_mode,
                None,
                Some(&rec.session_id),
                Some(&spec.provider_id),
            )
            .await
        } else {
            json!([])
        };
        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));
        let acp_res = match conn
            .client
            .new_session(&effective_cwd, mcp_servers, timeout)
            .await
        {
            Ok(r) => r,
            Err(e) => {
                if let Some(ref live) = existing_live_opt {
                    let _ = live.stream_tx.send(json!({
                        "type": "compaction_state",
                        "status": "failed",
                    }));
                }
                return Err(SupervisorError::from_acp("语义压实重建会话失败", e));
            }
        };

        let acp_sid = acp_res
            .get("sessionId")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_default();

        // Sync fresh session config options and re-apply user's previous selections (model/effort/mode)
        // so rebuilding a clean session never silently resets model or thinking level to engine defaults.
        if let Some(opts) = acp_res.get("configOptions").filter(|v| v.is_array()) {
            rec.config_options = opts.clone();
        }
        let mut config_restored = false;
        if !acp_sid.is_empty() && !desired_configs.is_empty() {
            let current_new_configs = Self::extract_config_selections(&rec.config_options);
            for (cid, desired_val) in &desired_configs {
                let already_matches = current_new_configs
                    .iter()
                    .any(|(nid, nval)| nid == cid && nval == desired_val);
                if already_matches {
                    continue;
                }
                if let Ok(cfg_res) = conn
                    .client
                    .set_config_option(&acp_sid, cid, desired_val, Duration::from_secs(10))
                    .await
                {
                    if let Some(next_opts) = cfg_res.get("configOptions").filter(|v| v.is_array()) {
                        rec.config_options = next_opts.clone();
                    }
                    config_restored = true;
                }
            }
        }

        let old_live_opt = self.live.lock().await.remove(session_id);
        let mut old_session_to_close: Option<(Arc<PooledConnection>, String)> = None;
        let (stream_tx, preserved_queue, preserved_queue_rev, preserved_native_cmds) =
            if let Some(old_live) = old_live_opt {
                let mut st = old_live.state.lock().await;
                self.flush_buffers(&old_live, &mut st);
                if let Some(handle) = st.active_turn.take() {
                    handle.abort();
                }
                let had_perms = !st.pending_permissions.is_empty();
                for (_, mut perm) in st.pending_permissions.drain() {
                    if let Some(tx) = perm.tx.take() {
                        let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                    }
                }
                if had_perms {
                    self.publish_inbox_updated("session_rebuilt", &st.record.session_id);
                }
                if let Some(old_acp_sid) = st.record.acp_session_id.as_deref() {
                    old_live.conn.acp_to_sup.lock().await.remove(old_acp_sid);
                    if !old_acp_sid.is_empty() && old_acp_sid != acp_sid {
                        old_session_to_close =
                            Some((Arc::clone(&old_live.conn), old_acp_sid.to_string()));
                    }
                }
                // Preserve updated usage from summarization while keeping restored config_options
                let restored_cfg = rec.config_options.clone();
                rec = st.record.clone();
                if !restored_cfg.is_null() {
                    rec.config_options = restored_cfg;
                }
                (
                    old_live.stream_tx.clone(),
                    std::mem::take(&mut st.prompt_queue),
                    st.queue_rev,
                    st.native_slash_commands.clone(),
                )
            } else {
                (broadcast::channel(512).0, VecDeque::new(), 0, Vec::new())
            };

        if let Some((old_conn, old_sid)) = old_session_to_close {
            tokio::spawn(async move {
                old_conn.client.close_session(&old_sid).await;
            });
        }

        rec.acp_session_id = if acp_sid.is_empty() {
            None
        } else {
            Some(acp_sid.clone())
        };
        let mut rebuilt_usage = rec.usage.as_object().cloned().unwrap_or_default();
        // Snapshot cumulative totals as base offsets so DSH `session_projcache` (whose
        // new ACP session JSON starts from 0) stays strictly monotonic across rebuilds.
        if let Some(v) = rebuilt_usage.get("cum_input_tokens").and_then(|v| v.as_u64()) {
            rebuilt_usage.insert("_cum_base_input_tokens".to_string(), json!(v));
        }
        if let Some(v) = rebuilt_usage.get("cum_output_tokens").and_then(|v| v.as_u64()) {
            rebuilt_usage.insert("_cum_base_output_tokens".to_string(), json!(v));
        }
        if let Some(v) = rebuilt_usage.get("cum_cache_read_tokens").and_then(|v| v.as_u64()) {
            rebuilt_usage.insert("_cum_base_cache_read_tokens".to_string(), json!(v));
        }
        if let Some(v) = rebuilt_usage.get("cum_cache_write_tokens").and_then(|v| v.as_u64()) {
            rebuilt_usage.insert("_cum_base_cache_write_tokens".to_string(), json!(v));
        }
        if let Some(v) = rebuilt_usage
            .get("cum_uncached_input_tokens")
            .or_else(|| rebuilt_usage.get("uncached_input_tokens"))
            .and_then(|v| v.as_u64())
        {
            rebuilt_usage.insert("_cum_base_uncached_input_tokens".to_string(), json!(v));
        }
        rebuilt_usage.remove("_dsh_projcache_seq");
        rebuilt_usage.remove("used");
        rebuilt_usage.remove("last_step_input_tokens");
        rebuilt_usage.remove("last_turn_input_tokens");
        rebuilt_usage.remove("last_compacted_after_tokens");
        rebuilt_usage.insert("compacted".to_string(), json!(true));
        let prev_cmp_count = rebuilt_usage
            .get("compaction_count")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        rebuilt_usage.insert("compaction_count".to_string(), json!(prev_cmp_count + 1));
        if let Some(before_tok) = prev_before_tok {
            rebuilt_usage.insert("last_compacted_before_tokens".to_string(), json!(before_tok));
        }
        rebuilt_usage.insert("last_compacted_source".to_string(), json!(effective_mode));
        rec.usage = Value::Object(rebuilt_usage);
        rec.status = "READY".to_string();
        rec.error = None;
        rec.closed_at = None;
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;

        let live = Arc::new(LiveSession {
            conn: Arc::clone(&conn),
            stream_tx,
            state: Mutex::new(LiveSessionState {
                record: rec.clone(),
                context_preamble: pkt.preamble,
                context_sent: false,
                thought_buf: String::new(),
                thought_started_at: None,
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                turn_started_at: None,
                speed_meter: ActiveStreamSpeedMeter::default(),
                prev_turn_usage_snapshot: None,
                native_slash_commands: preserved_native_cmds,
                native_compacting: false,
                internal_capture_active: false,
                internal_capture_buf: String::new(),
                compaction_summary_buf: String::new(),
                compaction_before_tokens: None,
                pending_explicit_native_compact: None,
                last_context_peak_tokens: 0,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
                last_activity: Instant::now(),
                auto_title_enabled: false,
                title_manually_set: false,
                title_ai_generated: true,
                title_auto_in_flight: false,
                first_user_prompt: String::new(),
                last_assistant_reply: String::new(),
                last_turn_rationale: None,
                prompt_queue: preserved_queue,
                queue_rev: preserved_queue_rev,
                steering_in_flight: false,
            }),
        });
        if !acp_sid.is_empty() {
            conn.acp_to_sup
                .lock()
                .await
                .insert(acp_sid.clone(), session_id.to_string());
        }
        self.live
            .lock()
            .await
            .insert(session_id.to_string(), Arc::clone(&live));

        if config_restored && rec.config_options.is_array() {
            let _ = live.stream_tx.send(json!({
                "type": "config_options",
                "config_options": rec.config_options,
            }));
        }
        let _ = live.stream_tx.send(json!({
            "type": "usage",
            "usage": rec.usage,
        }));
        let _ = live.stream_tx.send(json!({
            "type": "compaction_state",
            "status": "completed",
            "mode": effective_mode,
            "before_tokens": prev_before_tok,
            "after_tokens": Value::Null,
        }));

        self.persist_and_emit(
            &live,
            &rec,
            "session_compacted",
            json!({
                "mode": effective_mode,
                "model_summarized": llm_handoff_summary.is_some(),
                "fallback_reason": fallback_reason,
                "before_turns": pkt.before_turns,
                "before_tokens": prev_before_tok,
                "kept_recent_turns": eff_keep,
                "omitted_items": pkt.omitted_items,
                "compacted_chars": pkt.compacted_chars,
                "touched_files_count": pkt.touched_files.len(),
                "touched_files": pkt.touched_files,
                "summary": pkt.summary_preview,
                "handoff_summary": pkt.handoff_summary,
            }),
        );
        self.publish_global_status(&rec);
        let mut detail = self.get_session_detail(session_id).await?;
        if let Some(obj) = detail.as_object_mut() {
            obj.insert(
                "compaction".to_string(),
                json!({
                    "ok": true,
                    "mode": effective_mode,
                    "model_summarized": llm_handoff_summary.is_some(),
                    "fallback_reason": fallback_reason,
                    "before_turns": pkt.before_turns,
                    "before_tokens": prev_before_tok,
                    "kept_recent_turns": eff_keep,
                    "omitted_items": pkt.omitted_items,
                    "compacted_chars": pkt.compacted_chars,
                    "touched_files_count": pkt.touched_files.len(),
                    "summary": pkt.summary_preview,
                    "handoff_summary": pkt.handoff_summary,
                }),
            );
        }
        Ok(detail)
    }

    pub async fn resume_session(&self, session_id: &str) -> Result<Value, SupervisorError> {
        let existing_opt = self.live.lock().await.get(session_id).cloned();
        if let Some(existing) = existing_opt {
            if existing.conn.client.is_running() {
                return self.get_session_detail(session_id).await;
            }
        }
        let Some(mut rec) = store::get_supervisor_session(&self.data_dir, session_id)
            .map_err(SupervisorError::internal)?
        else {
            return Err(SupervisorError::not_found(format!(
                "Supervisor session not found: {}",
                session_id
            )));
        };
        let spec = self.find_provider_spec(&rec.provider_id)?;
        let conn = self.acquire_connection(&spec, &rec.supervision_mode).await?;
        let eff_raw = rec
            .worktree_path
            .as_deref()
            .or(rec.cwd.as_deref())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.data_dir.clone());
        let effective_cwd = if eff_raw.is_dir() {
            fs::canonicalize(&eff_raw).unwrap_or(eff_raw)
        } else {
            self.data_dir.clone()
        };
        let mcp_servers = if spec.pass_mcp_servers && !spec.is_builtin_mock {
            self.build_mcp_servers(
                Some(&effective_cwd),
                &rec.supervision_mode,
                None,
                Some(&rec.session_id),
                Some(&spec.provider_id),
            )
            .await
        } else {
            json!([])
        };
        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));

        let mut resumed_mode = "acp_resume";
        let acp_res = if let Some(prev_sid) = rec.acp_session_id.as_deref().filter(|s| !s.is_empty())
        {
            if conn.client.supports_resume().await {
                match conn
                    .client
                    .resume_session(prev_sid, &effective_cwd, mcp_servers.clone(), timeout)
                    .await
                {
                    Ok(r) => r,
                    Err(_) if conn.client.supports_load().await => {
                        match conn
                            .client
                            .load_session(prev_sid, &effective_cwd, mcp_servers.clone(), timeout)
                            .await
                        {
                            Ok(r) => {
                                resumed_mode = "acp_load";
                                r
                            }
                            Err(_) => {
                                resumed_mode = "fresh_continuation";
                                conn.client
                                    .new_session(&effective_cwd, mcp_servers.clone(), timeout)
                                    .await
                                    .map_err(|e| {
                                        SupervisorError::from_acp("Failed to resume session", e)
                                    })?
                            }
                        }
                    }
                    Err(_) => {
                        resumed_mode = "fresh_continuation";
                        conn.client
                            .new_session(&effective_cwd, mcp_servers.clone(), timeout)
                            .await
                            .map_err(|e| SupervisorError::from_acp("Failed to resume session", e))?
                    }
                }
            } else if conn.client.supports_load().await {
                match conn
                    .client
                    .load_session(prev_sid, &effective_cwd, mcp_servers.clone(), timeout)
                    .await
                {
                    Ok(r) => {
                        resumed_mode = "acp_load";
                        r
                    }
                    Err(_) => {
                        resumed_mode = "fresh_continuation";
                        conn.client
                            .new_session(&effective_cwd, mcp_servers.clone(), timeout)
                            .await
                            .map_err(|e| SupervisorError::from_acp("Failed to resume session", e))?
                    }
                }
            } else {
                resumed_mode = "fresh_continuation";
                conn.client
                    .new_session(&effective_cwd, mcp_servers.clone(), timeout)
                    .await
                    .map_err(|e| SupervisorError::from_acp("Failed to resume session", e))?
            }
        } else {
            resumed_mode = "fresh_continuation";
            conn.client
                .new_session(&effective_cwd, mcp_servers.clone(), timeout)
                .await
                .map_err(|e| SupervisorError::from_acp("Failed to resume session", e))?
        };

        let acp_sid = acp_res
            .get("sessionId")
            .and_then(|v| v.as_str())
            .map(String::from)
            .or_else(|| {
                if resumed_mode == "fresh_continuation" {
                    None
                } else {
                    rec.acp_session_id.clone()
                }
            })
            .unwrap_or_default();
        rec.acp_session_id = if acp_sid.is_empty() {
            None
        } else {
            Some(acp_sid.clone())
        };
        rec.agent_info = conn.client.agent_info().await;
        if let Some(opts) = acp_res.get("configOptions").filter(|v| v.is_array()) {
            rec.config_options = opts.clone();
        } else if resumed_mode == "fresh_continuation" {
            rec.config_options = json!([]);
        }
        let prev_updated_at = rec.updated_at.clone();
        rec.status = "READY".to_string();
        rec.error = None;
        rec.closed_at = None;
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;

        let (preamble, context_already_sent) = if resumed_mode == "fresh_continuation" {
            let (p, _, _, _) = self.build_handoff_context_preamble(&rec, &effective_cwd, None);
            (p, false)
        } else {
            let inc_mem = crate::memory::build_incremental_memory_sync(
                &self.data_dir,
                rec.project_id.as_deref(),
                &prev_updated_at,
                6,
                1600,
            );
            if !inc_mem.is_empty() {
                (inc_mem, false)
            } else {
                (
                    format!(
                        "你正在 Personal AI Workbench 的日常会话模式（scope={}，title={}）中协助操作员。\n工作目录：`{}`。",
                        rec.scope_kind,
                        rec.title,
                        norm_slash(&effective_cwd)
                    ),
                    true,
                )
            }
        };
        let (stream_tx, _) = broadcast::channel(512);
        let initial_peak_tokens = effective_context_used(&rec.usage)
            .map(|(u, _)| u)
            .unwrap_or(0);
        let live = Arc::new(LiveSession {
            conn: Arc::clone(&conn),
            stream_tx,
            state: Mutex::new(LiveSessionState {
                record: rec.clone(),
                context_preamble: preamble,
                context_sent: context_already_sent,
                thought_buf: String::new(),
                thought_started_at: None,
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                turn_started_at: None,
                speed_meter: ActiveStreamSpeedMeter::default(),
                prev_turn_usage_snapshot: None,
                native_slash_commands: Vec::new(),
                native_compacting: false,
                internal_capture_active: false,
                internal_capture_buf: String::new(),
                compaction_summary_buf: String::new(),
                compaction_before_tokens: None,
                pending_explicit_native_compact: None,
                last_context_peak_tokens: initial_peak_tokens,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
                last_activity: Instant::now(),
                auto_title_enabled: false,
                title_manually_set: false,
                title_ai_generated: true,
                title_auto_in_flight: false,
                first_user_prompt: String::new(),
                last_assistant_reply: String::new(),
                last_turn_rationale: None,
                prompt_queue: VecDeque::new(),
                queue_rev: 0,
                steering_in_flight: false,
            }),
        });
        if !acp_sid.is_empty() {
            conn.acp_to_sup
                .lock()
                .await
                .insert(acp_sid.clone(), session_id.to_string());
        }
        self.live
            .lock()
            .await
            .insert(session_id.to_string(), Arc::clone(&live));

        self.persist_and_emit(
            &live,
            &rec,
            "session_resumed",
            json!({
                "mode": resumed_mode,
                "acp_session_id": acp_sid,
                "provider_id": rec.provider_id,
                "cwd": rec.cwd,
                "worktree_path": rec.worktree_path,
            }),
        );
        self.publish_global_status(&rec);
        self.get_session_detail(session_id).await
    }

    /// Switches an existing thread/session to another ACP/CLI provider IN PLACE,
    /// preserving `session_id`, `cwd`, `worktree_path`, `permission_policy`, and
    /// injecting a PrivacyGate-sanitized handoff transcript on the next turn.
    pub async fn switch_provider(
        &self,
        session_id: &str,
        next_provider_id: &str,
    ) -> Result<Value, SupervisorError> {
        let next_pid = next_provider_id.trim();
        if next_pid.is_empty() {
            return Err(SupervisorError::bad_request("provider_id is required"));
        }
        let spec = self.find_provider_spec(next_pid)?;

        // Peek current record without tearing down the old live session until the new one connects
        let existing_live_opt = self.live.lock().await.get(session_id).cloned();
        let mut rec = if let Some(existing_live) = existing_live_opt.as_ref() {
            existing_live.state.lock().await.record.clone()
        } else {
            store::get_supervisor_session(&self.data_dir, session_id)
                .map_err(SupervisorError::internal)?
                .ok_or_else(|| {
                    SupervisorError::not_found(format!(
                        "Supervisor session not found: {}",
                        session_id
                    ))
                })?
        };

        let prev_provider = rec.provider_id.clone();
        let conn = self.acquire_connection(&spec, &rec.supervision_mode).await?;
        let eff_raw = rec
            .worktree_path
            .as_deref()
            .or(rec.cwd.as_deref())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.data_dir.clone());
        let effective_cwd = if eff_raw.is_dir() {
            fs::canonicalize(&eff_raw).unwrap_or(eff_raw)
        } else {
            self.data_dir.clone()
        };
        let mcp_servers = if spec.pass_mcp_servers && !spec.is_builtin_mock {
            self.build_mcp_servers(
                Some(&effective_cwd),
                &rec.supervision_mode,
                None,
                Some(&rec.session_id),
                Some(&spec.provider_id),
            )
            .await
        } else {
            json!([])
        };
        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));
        let acp_res = conn
            .client
            .new_session(&effective_cwd, mcp_servers, timeout)
            .await
            .map_err(|e| SupervisorError::from_acp("Failed to switch ACP provider", e))?;

        // New ACP session is live: now atomically detach the old live session and flush any buffered text
        let old_live_opt = self.live.lock().await.remove(session_id);
        let stream_tx = if let Some(old_live) = old_live_opt {
            let mut st = old_live.state.lock().await;
            self.flush_buffers(&old_live, &mut st);
            if let Some(handle) = st.active_turn.take() {
                handle.abort();
            }
            let had_perms = !st.pending_permissions.is_empty();
            for (_, mut perm) in st.pending_permissions.drain() {
                if let Some(tx) = perm.tx.take() {
                    let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                }
            }
            if had_perms {
                self.publish_inbox_updated("provider_switched", &st.record.session_id);
            }
            if let Some(old_acp_sid) = st.record.acp_session_id.as_deref() {
                old_live.conn.acp_to_sup.lock().await.remove(old_acp_sid);
            }
            rec = st.record.clone();
            old_live.stream_tx.clone()
        } else {
            broadcast::channel(512).0
        };

        let acp_sid = acp_res
            .get("sessionId")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_default();
        rec.provider_id = spec.provider_id.clone();
        rec.acp_session_id = if acp_sid.is_empty() {
            None
        } else {
            Some(acp_sid.clone())
        };
        rec.agent_info = conn.client.agent_info().await;
        rec.config_options = acp_res
            .get("configOptions")
            .filter(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| json!([]));
        // Reset provider-scoped context/cache metrics so old provider stats (e.g. DSH projcache)
        // never bleed into the newly attached provider's session bar.
        rec.usage = json!({});
        rec.status = "READY".to_string();
        rec.error = None;
        rec.closed_at = None;
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;

        let (preamble, handoff_turns, omitted_turns, handoff_chars) =
            self.build_handoff_context_preamble(&rec, &effective_cwd, Some(&prev_provider));

        let live = Arc::new(LiveSession {
            conn: Arc::clone(&conn),
            stream_tx,
            state: Mutex::new(LiveSessionState {
                record: rec.clone(),
                context_preamble: preamble,
                context_sent: false,
                thought_buf: String::new(),
                thought_started_at: None,
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                turn_started_at: None,
                speed_meter: ActiveStreamSpeedMeter::default(),
                prev_turn_usage_snapshot: None,
                native_slash_commands: Vec::new(),
                native_compacting: false,
                internal_capture_active: false,
                internal_capture_buf: String::new(),
                compaction_summary_buf: String::new(),
                compaction_before_tokens: None,
                pending_explicit_native_compact: None,
                last_context_peak_tokens: 0,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
                last_activity: Instant::now(),
                auto_title_enabled: false,
                title_manually_set: false,
                title_ai_generated: true,
                title_auto_in_flight: false,
                first_user_prompt: String::new(),
                last_assistant_reply: String::new(),
                last_turn_rationale: None,
                prompt_queue: VecDeque::new(),
                queue_rev: 0,
                steering_in_flight: false,
            }),
        });
        if !acp_sid.is_empty() {
            conn.acp_to_sup
                .lock()
                .await
                .insert(acp_sid.clone(), session_id.to_string());
        }
        self.live
            .lock()
            .await
            .insert(session_id.to_string(), Arc::clone(&live));

        let _ = live.stream_tx.send(json!({
            "type": "config_options",
            "config_options": rec.config_options,
        }));
        self.persist_and_emit(
            &live,
            &rec,
            "provider_switched",
            json!({
                "from_provider": prev_provider,
                "to_provider": rec.provider_id,
                "acp_session_id": acp_sid,
                "handoff_turns": handoff_turns,
                "omitted_turns": omitted_turns,
                "handoff_chars": handoff_chars,
            }),
        );
        self.publish_global_status(&rec);
        self.get_session_detail(session_id).await
    }

    /// Switches an existing thread/session's active working tree (between main repo and
    /// existing/newly created Git worktrees) IN PLACE while preserving `session_id` and history.
    pub async fn switch_worktree(
        &self,
        session_id: &str,
        worktree_path: Option<String>,
        create_worktree_task: Option<String>,
    ) -> Result<Value, SupervisorError> {
        let existing_live_opt = self.live.lock().await.get(session_id).cloned();
        let mut rec = if let Some(existing_live) = existing_live_opt.as_ref() {
            existing_live.state.lock().await.record.clone()
        } else {
            store::get_supervisor_session(&self.data_dir, session_id)
                .map_err(SupervisorError::internal)?
                .ok_or_else(|| {
                    SupervisorError::not_found(format!(
                        "Supervisor session not found: {}",
                        session_id
                    ))
                })?
        };

        let project_id = rec
            .project_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| SupervisorError::bad_request("当前会话未绑定 Git 项目，无法切换 Worktree"))?;

        let proj = crate::git::get_project(&self.data_dir, &project_id)
            .map_err(|e| SupervisorError::bad_request(e.message))?;
        let primary_path = proj
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let (next_wt_opt, created_branch): (Option<String>, Option<String>) =
            if let Some(task) = create_worktree_task
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let created = crate::git::create_worktree(&self.data_dir, &project_id, task, None)
                    .await
                    .map_err(|e| SupervisorError::bad_request(e.message))?;
                let p = created
                    .get("path")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let b = created
                    .get("branch")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                (p, b)
            } else if let Some(wt_raw) = worktree_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let resolved = crate::git::resolve_repo_cwd(&self.data_dir, &project_id, Some(wt_raw))
                    .map_err(|e| SupervisorError::bad_request(e.message))?;
                let norm = norm_slash(&resolved);
                let norm_primary = norm_slash(Path::new(&primary_path));
                if norm.eq_ignore_ascii_case(&norm_primary) {
                    (None, None)
                } else {
                    (Some(norm), None)
                }
            } else {
                (None, None)
            };

        let effective_cwd = match next_wt_opt.as_deref() {
            Some(wt) => PathBuf::from(wt),
            None => PathBuf::from(&primary_path),
        };
        let effective_cwd = fs::canonicalize(&effective_cwd).unwrap_or(effective_cwd);
        let prev_wt = rec.worktree_path.clone();

        // If session is currently offline/dormant, update record directly without spawning ACP
        if existing_live_opt.is_none() {
            rec.worktree_path = next_wt_opt.clone();
            rec.cwd = Some(norm_slash(&effective_cwd));
            store::save_supervisor_session(&self.data_dir, &mut rec)
                .map_err(SupervisorError::internal)?;
            self.publish_global_status(&rec);
            let mut detail = self.get_session_detail(session_id).await?;
            if let Some(obj) = detail.as_object_mut() {
                if let Some(br) = created_branch {
                    obj.insert("created_branch".to_string(), json!(br));
                }
            }
            return Ok(detail);
        }

        // Session is live: spin up replacement ACP session bound to the new working directory
        let spec = self.find_provider_spec(&rec.provider_id)?;
        let conn = self.acquire_connection(&spec, &rec.supervision_mode).await?;
        let project_disabled_mcp: Option<HashSet<String>> = proj
            .get("disabled_mcp_servers")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
                    .collect::<HashSet<String>>()
            })
            .filter(|s| !s.is_empty());
        let mcp_servers = if spec.pass_mcp_servers && !spec.is_builtin_mock {
            self.build_mcp_servers(
                Some(&effective_cwd),
                &rec.supervision_mode,
                project_disabled_mcp.as_ref(),
                Some(&rec.session_id),
                Some(&spec.provider_id),
            )
            .await
        } else {
            json!([])
        };
        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));
        let acp_res = conn
            .client
            .new_session(&effective_cwd, mcp_servers, timeout)
            .await
            .map_err(|e| SupervisorError::from_acp("切换工作目录后重新连接会话失败", e))?;

        let old_live_opt = self.live.lock().await.remove(session_id);
        let stream_tx = if let Some(old_live) = old_live_opt {
            let mut st = old_live.state.lock().await;
            self.flush_buffers(&old_live, &mut st);
            if let Some(handle) = st.active_turn.take() {
                handle.abort();
            }
            let had_perms = !st.pending_permissions.is_empty();
            for (_, mut perm) in st.pending_permissions.drain() {
                if let Some(tx) = perm.tx.take() {
                    let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                }
            }
            if had_perms {
                self.publish_inbox_updated("session_rewound", &st.record.session_id);
            }
            if let Some(old_acp_sid) = st.record.acp_session_id.as_deref() {
                old_live.conn.acp_to_sup.lock().await.remove(old_acp_sid);
            }
            rec = st.record.clone();
            old_live.stream_tx.clone()
        } else {
            broadcast::channel(512).0
        };

        let acp_sid = acp_res
            .get("sessionId")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_default();
        rec.worktree_path = next_wt_opt.clone();
        rec.cwd = Some(norm_slash(&effective_cwd));
        rec.acp_session_id = if acp_sid.is_empty() {
            None
        } else {
            Some(acp_sid.clone())
        };
        rec.config_options = acp_res
            .get("configOptions")
            .filter(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| json!([]));
        rec.status = "READY".to_string();
        rec.error = None;
        rec.closed_at = None;
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;

        let (preamble, handoff_turns, omitted_turns, handoff_chars) =
            self.build_handoff_context_preamble(&rec, &effective_cwd, None);

        let live = Arc::new(LiveSession {
            conn: Arc::clone(&conn),
            stream_tx,
            state: Mutex::new(LiveSessionState {
                record: rec.clone(),
                context_preamble: preamble,
                context_sent: false,
                thought_buf: String::new(),
                thought_started_at: None,
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                turn_started_at: None,
                speed_meter: ActiveStreamSpeedMeter::default(),
                prev_turn_usage_snapshot: None,
                native_slash_commands: Vec::new(),
                native_compacting: false,
                internal_capture_active: false,
                internal_capture_buf: String::new(),
                compaction_summary_buf: String::new(),
                compaction_before_tokens: None,
                pending_explicit_native_compact: None,
                last_context_peak_tokens: 0,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
                last_activity: Instant::now(),
                auto_title_enabled: false,
                title_manually_set: false,
                title_ai_generated: true,
                title_auto_in_flight: false,
                first_user_prompt: String::new(),
                last_assistant_reply: String::new(),
                last_turn_rationale: None,
                prompt_queue: VecDeque::new(),
                queue_rev: 0,
                steering_in_flight: false,
            }),
        });
        if !acp_sid.is_empty() {
            conn.acp_to_sup
                .lock()
                .await
                .insert(acp_sid.clone(), session_id.to_string());
        }
        self.live
            .lock()
            .await
            .insert(session_id.to_string(), Arc::clone(&live));

        self.persist_and_emit(
            &live,
            &rec,
            "worktree_switched",
            json!({
                "from_worktree": prev_wt,
                "to_worktree": rec.worktree_path,
                "cwd": rec.cwd,
                "created_branch": created_branch,
                "handoff_turns": handoff_turns,
                "omitted_turns": omitted_turns,
                "handoff_chars": handoff_chars,
            }),
        );
        self.publish_global_status(&rec);
        let mut detail = self.get_session_detail(session_id).await?;
        if let Some(obj) = detail.as_object_mut() {
            if let Some(br) = created_branch {
                obj.insert("created_branch".to_string(), json!(br));
            }
        }
        Ok(detail)
    }

    pub(super) fn detect_image_mime(bytes: &[u8], content_type: Option<&str>, filename: &str) -> Option<(&'static str, &'static str)> {
        if bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Some(("image/png", "png"));
        }
        if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
            return Some(("image/jpeg", "jpg"));
        }
        if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
            return Some(("image/gif", "gif"));
        }
        if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
            return Some(("image/webp", "webp"));
        }
        let ct = content_type.unwrap_or("").to_ascii_lowercase();
        let ext = Path::new(filename)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ct.contains("image/png") || ext == "png" {
            Some(("image/png", "png"))
        } else if ct.contains("image/jpeg") || ct.contains("image/jpg") || ext == "jpg" || ext == "jpeg" {
            Some(("image/jpeg", "jpg"))
        } else if ct.contains("image/webp") || ext == "webp" {
            Some(("image/webp", "webp"))
        } else if ct.contains("image/gif") || ext == "gif" {
            Some(("image/gif", "gif"))
        } else {
            None
        }
    }

    pub(super) fn attachments_dir(&self) -> PathBuf {
        self.data_dir.join("runs").join("_attachments")
    }

    /// Stores a validated chat image attachment under `runs/_attachments/`.
    pub fn save_chat_attachment(
        &self,
        raw_filename: &str,
        content_type: Option<&str>,
        bytes: &[u8],
    ) -> Result<PromptAttachment, SupervisorError> {
        const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
        if bytes.is_empty() {
            return Err(SupervisorError::bad_request("上传图片为空"));
        }
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(SupervisorError::bad_request("单张图片大小不能超过 20 MB"));
        }
        let base_name = raw_filename
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(raw_filename)
            .trim();
        let (mime_type, default_ext) = Self::detect_image_mime(bytes, content_type, base_name)
            .ok_or_else(|| SupervisorError::bad_request("仅支持 PNG / JPEG / WebP / GIF 图片格式"))?;
        let cleaned: String = base_name
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let collapsed = cleaned.trim_start_matches('.').trim_matches('_');
        let mut sanitized_name = if collapsed.is_empty() {
            format!("image.{}", default_ext)
        } else {
            collapsed.chars().take(100).collect::<String>()
        };
        if Path::new(&sanitized_name).extension().is_none() {
            sanitized_name = format!("{}.{}", sanitized_name, default_ext);
        }
        let dir = self.attachments_dir();
        fs::create_dir_all(&dir).map_err(|e| SupervisorError::internal(e.to_string()))?;
        let short_id = uuid::Uuid::new_v4().simple().to_string()[..10].to_string();
        let stored_name = format!("{}_{}", short_id, sanitized_name);
        let dest = dir.join(&stored_name);
        fs::write(&dest, bytes).map_err(|e| SupervisorError::internal(e.to_string()))?;
        Ok(PromptAttachment {
            id: short_id,
            name: sanitized_name,
            mime_type: mime_type.to_string(),
            path: format!("runs/_attachments/{}", stored_name),
            url: format!("/api/attachments/{}", stored_name),
            size_bytes: bytes.len() as u64,
        })
    }

    /// Reads a validated local image file by path (used by native desktop drag-and-drop)
    /// and stores it via `save_chat_attachment`. Rejects remote UNC share paths and oversized files.
    pub fn save_chat_attachment_from_path(
        &self,
        raw_path: &str,
    ) -> Result<PromptAttachment, SupervisorError> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err(SupervisorError::bad_request("文件路径不能为空"));
        }
        if cfg!(target_os = "windows") && (trimmed.starts_with("\\\\") || trimmed.starts_with("//")) {
            return Err(SupervisorError::bad_request("不支持直接读取远程网络共享路径"));
        }
        let path = PathBuf::from(trimmed);
        let meta = fs::metadata(&path)
            .map_err(|_| SupervisorError::not_found(format!("找不到文件：{}", trimmed)))?;
        if !meta.is_file() {
            return Err(SupervisorError::bad_request("目标路径不是普通文件"));
        }
        const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
        if meta.len() > MAX_IMAGE_BYTES {
            return Err(SupervisorError::bad_request("单张图片大小不能超过 20 MB"));
        }
        let bytes = fs::read(&path)
            .map_err(|e| SupervisorError::internal(format!("读取本地图片失败：{}", e)))?;
        let fname = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("image.png");
        self.save_chat_attachment(fname, None, &bytes)
    }

    /// Default streaming upload cap for browser-dropped general files (1 GiB).
    /// Can be overridden via `WORKFLOW_MAX_UPLOAD_BYTES` (clamped to 1 MiB ..= 10 GiB).
    pub const DEFAULT_MAX_DROPPED_FILE_BYTES: u64 = 1024 * 1024 * 1024;
    /// Tighter upload cap enforced on remote/LAN mobile listeners (20 MiB).
    pub const REMOTE_MAX_DROPPED_FILE_BYTES: u64 = 20 * 1024 * 1024;

    pub fn max_dropped_file_bytes() -> u64 {
        const MIN_CAP: u64 = 1024 * 1024;
        const MAX_CAP: u64 = 10 * 1024 * 1024 * 1024;
        std::env::var("WORKFLOW_MAX_UPLOAD_BYTES")
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .map(|v| v.clamp(MIN_CAP, MAX_CAP))
            .unwrap_or(Self::DEFAULT_MAX_DROPPED_FILE_BYTES)
    }

    /// Allocates a safe, unique target path under `runs/_attachments/files/` for a dropped file
    /// without buffering its contents in memory.
    pub fn prepare_dropped_file_target(
        &self,
        raw_filename: &str,
    ) -> Result<(String, String, PathBuf), SupervisorError> {
        let base_name = raw_filename
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(raw_filename)
            .trim();
        let cleaned: String = base_name
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let collapsed = cleaned.trim_start_matches('.').trim();
        let sanitized_name = if collapsed.is_empty() {
            "dropped_file.bin".to_string()
        } else {
            collapsed.chars().take(120).collect::<String>()
        };
        let dir = self.attachments_dir().join("files");
        fs::create_dir_all(&dir).map_err(|e| SupervisorError::internal(e.to_string()))?;
        let short_id = uuid::Uuid::new_v4().simple().to_string()[..10].to_string();
        let stored_name = format!("{}_{}", short_id, sanitized_name);
        let dest = dir.join(&stored_name);
        Ok((short_id, sanitized_name, dest))
    }

    /// Stores a browser-dropped general file safely under `runs/_attachments/files/`
    /// so browser users dragging non-image files receive a real local path chip.
    pub fn save_dropped_file(
        &self,
        raw_filename: &str,
        bytes: &[u8],
    ) -> Result<Value, SupervisorError> {
        let max_bytes = Self::max_dropped_file_bytes();
        if bytes.is_empty() {
            return Err(SupervisorError::bad_request("上传文件为空"));
        }
        if (bytes.len() as u64) > max_bytes {
            let limit_mb = (max_bytes / (1024 * 1024)).max(1);
            return Err(SupervisorError::bad_request(format!(
                "单个上传文件不能超过 {} MB",
                limit_mb
            )));
        }
        let (short_id, sanitized_name, dest) = self.prepare_dropped_file_target(raw_filename)?;
        fs::write(&dest, bytes).map_err(|e| SupervisorError::internal(e.to_string()))?;
        let canon = fs::canonicalize(&dest).unwrap_or(dest);
        Ok(json!({
            "id": short_id,
            "name": sanitized_name,
            "path": norm_slash(&canon),
            "size_bytes": bytes.len() as u64,
        }))
    }

    /// Resolves a stored chat attachment strictly confined under `runs/_attachments/`.
    pub fn resolve_chat_attachment(&self, stored_name: &str) -> Result<(PathBuf, &'static str), SupervisorError> {
        let name = stored_name.trim();
        if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
            return Err(SupervisorError::bad_request("无效的附件文件名"));
        }
        let dir = self.attachments_dir();
        let dir_canon = fs::canonicalize(&dir)
            .map_err(|_| SupervisorError::not_found("附件目录不存在"))?;
        let target = dir_canon.join(name);
        let target_canon = fs::canonicalize(&target)
            .map_err(|_| SupervisorError::not_found("找不到指定的图片附件"))?;
        if !target_canon.starts_with(&dir_canon) || !target_canon.is_file() {
            return Err(SupervisorError::bad_request("附件路径越界或不存在"));
        }
        let ext = target_canon
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let mime = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            _ => "application/octet-stream",
        };
        Ok((target_canon, mime))
    }

    pub async fn is_session_live(&self, session_id: &str) -> bool {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        let Some(live) = live_opt else {
            return false;
        };
        let st = live.state.lock().await;
        st.record.status == "READY"
    }

    pub async fn queue_session_preamble(&self, session_id: &str, preamble: String) {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        if let Some(live) = live_opt {
            let mut st = live.state.lock().await;
            st.context_preamble = preamble;
            st.context_sent = false;
        }
    }

    pub async fn emit_user_and_assistant_messages(
        &self,
        session_id: &str,
        user_text: &str,
        assistant_text: &str,
    ) {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        if let Some(live) = live_opt {
            let st = live.state.lock().await;
            if !user_text.trim().is_empty() {
                self.persist_and_emit(
                    &live,
                    &st.record,
                    "user_message",
                    json!({ "text": user_text.trim() }),
                );
            }
            if !assistant_text.trim().is_empty() {
                self.persist_and_emit(
                    &live,
                    &st.record,
                    "assistant_message",
                    json!({ "text": assistant_text.trim() }),
                );
            }
        } else if let Ok(Some(rec)) = store::get_supervisor_session(&self.data_dir, session_id) {
            if !user_text.trim().is_empty() {
                let _ = store::append_supervisor_event(
                    &self.data_dir,
                    &rec.session_id,
                    rec.run_id.as_deref(),
                    rec.step_id.as_deref(),
                    "user_message",
                    &json!({ "text": user_text.trim() }),
                );
            }
            if !assistant_text.trim().is_empty() {
                let _ = store::append_supervisor_event(
                    &self.data_dir,
                    &rec.session_id,
                    rec.run_id.as_deref(),
                    rec.step_id.as_deref(),
                    "assistant_message",
                    &json!({ "text": assistant_text.trim() }),
                );
            }
        }
    }

    pub async fn send_prompt(
        &self,
        session_id: &str,
        text: &str,
        step_id: Option<&str>,
        refresh_snapshot: bool,
    ) -> Result<Value, SupervisorError> {
        self.send_prompt_with_attachments(session_id, text, step_id, refresh_snapshot, &[])
            .await
    }

    pub async fn send_prompt_with_attachments(
        &self,
        session_id: &str,
        text: &str,
        step_id: Option<&str>,
        refresh_snapshot: bool,
        attachments: &[PromptAttachment],
    ) -> Result<Value, SupervisorError> {
        self.send_prompt_with_mode(session_id, text, step_id, refresh_snapshot, attachments, None)
            .await
    }

    /// Sends a prompt with optional non-blocking `queue_mode` when a turn is already in flight:
    /// - `"queue"`: appends the message to the session's FIFO queue (auto-dispatched when current turn ends).
    /// - `"steer"`: cancels the active turn immediately and dispatches the new steering instruction.
    /// - `None` / `"reject"`: preserves strict single-turn rejection error for compatibility.
    pub async fn send_prompt_with_mode(
        &self,
        session_id: &str,
        text: &str,
        step_id: Option<&str>,
        refresh_snapshot: bool,
        attachments: &[PromptAttachment],
        queue_mode: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        self.send_prompt_with_mode_boxed(
            session_id.to_string(),
            text.to_string(),
            step_id.map(String::from),
            refresh_snapshot,
            attachments.to_vec(),
            queue_mode.map(String::from),
        )
        .await
    }

    fn send_prompt_with_mode_boxed(
        &self,
        session_id: String,
        text: String,
        step_id: Option<String>,
        _refresh_snapshot: bool,
        attachments: Vec<PromptAttachment>,
        queue_mode: Option<String>,
    ) -> Pin<Box<dyn Future<Output = Result<Value, SupervisorError>> + Send + '_>> {
        Box::pin(async move {
        let session_id = session_id.as_str();
        let text = text.as_str();
        let step_id = step_id.as_deref();
        let attachments = attachments.as_slice();
        let queue_mode = queue_mode.as_deref();
        let live = self
            .live
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                SupervisorError::not_found(format!(
                    "Supervisor session '{}' is not active/connected",
                    session_id
                ))
            })?;
        if !live.conn.client.is_running() {
            return Err(SupervisorError::not_found(format!(
                "Supervisor session '{}' is not running",
                session_id
            )));
        }
        let clean = text.trim();
        if clean.is_empty() && attachments.is_empty() {
            return Err(SupervisorError::bad_request("Prompt text cannot be empty"));
        }

        let mode_norm = queue_mode
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let is_busy = {
            let st = live.state.lock().await;
            st.active_turn
                .as_ref()
                .map(|h| !h.is_finished())
                .unwrap_or(false)
        };
        if is_busy {
            if mode_norm == "queue" {
                let mut st = live.state.lock().await;
                if st.prompt_queue.len() >= 8 {
                    return Err(SupervisorError::bad_request(
                        "待发送消息队列已满（最多 8 条），请等待当前任务完成。",
                    ));
                }
                let qid = format!("q_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
                st.prompt_queue.push_back(QueuedPrompt {
                    id: qid.clone(),
                    text: clean.to_string(),
                    step_id: step_id.map(String::from),
                    refresh_snapshot: _refresh_snapshot,
                    attachments: attachments.to_vec(),
                    queued_at: now_iso_utc(),
                });
                st.queue_rev = st.queue_rev.saturating_add(1);
                let pos = st.prompt_queue.len();
                let snapshot = Self::serialize_queued_prompts(&st.prompt_queue);
                let queue_rev = st.queue_rev;
                self.persist_and_emit(
                    &live,
                    &st.record,
                    "prompt_queued",
                    json!({
                        "queue_id": qid,
                        "position": pos,
                        "queued_count": pos,
                        "queued_prompts": snapshot,
                        "queue_rev": queue_rev,
                        "preview": clean.chars().take(120).collect::<String>(),
                    }),
                );
                let mut out = Self::serialize_session(&st.record, Some(&live), Some(&st));
                if let Some(m) = out.as_object_mut() {
                    m.insert("queued".to_string(), json!(true));
                    m.insert("queue_id".to_string(), json!(qid));
                    m.insert("queue_position".to_string(), json!(pos));
                }
                return Ok(out);
            } else if mode_norm == "steer" {
                live.state.lock().await.steering_in_flight = true;
                let _ = self.cancel_turn_with_options(session_id, false).await;
                let deadline = Instant::now() + Duration::from_millis(2500);
                loop {
                    let busy_now = {
                        let live_opt = self.live.lock().await.get(session_id).cloned();
                        if let Some(la) = live_opt {
                            let st = la.state.lock().await;
                            st.active_turn
                                .as_ref()
                                .map(|h| !h.is_finished())
                                .unwrap_or(false)
                        } else {
                            false
                        }
                    };
                    if !busy_now || Instant::now() >= deadline {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
                let live_opt = self.live.lock().await.get(session_id).cloned();
                let (still_running, preserved_queue, preserved_queue_rev) = if let Some(la) = live_opt.as_ref() {
                    let mut st = la.state.lock().await;
                    let running = st
                        .active_turn
                        .as_ref()
                        .map(|h| !h.is_finished())
                        .unwrap_or(false);
                    if running {
                        st.steering_in_flight = false;
                        (true, std::mem::take(&mut st.prompt_queue), st.queue_rev)
                    } else {
                        (false, VecDeque::new(), 0)
                    }
                } else {
                    (false, VecDeque::new(), 0)
                };
                if still_running {
                    let _ = self.cancel_turn_with_options(session_id, true).await;
                    self.resume_session(session_id).await?;
                    if !preserved_queue.is_empty() || preserved_queue_rev > 0 {
                        if let Some(resumed_live) = self.live.lock().await.get(session_id).cloned()
                        {
                            let mut rst = resumed_live.state.lock().await;
                            rst.prompt_queue = preserved_queue;
                            rst.queue_rev = preserved_queue_rev;
                        }
                    }
                } else if live_opt.is_none() {
                    self.resume_session(session_id).await?;
                }
                if let Some(la) = self.live.lock().await.get(session_id).cloned() {
                    let mut st = la.state.lock().await;
                    st.steering_in_flight = false;
                    self.persist_and_emit(
                        &la,
                        &st.record,
                        "turn_steered",
                        json!({ "preview": clean.chars().take(120).collect::<String>() }),
                    );
                }
            }
        }
        let live = self
            .live
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                SupervisorError::not_found(format!(
                    "Supervisor session '{}' is not active/connected",
                    session_id
                ))
            })?;

        let resolved_attachments: Vec<(PromptAttachment, Option<PathBuf>)> = attachments
            .iter()
            .map(|att| {
                let stored = att
                    .url
                    .rsplit('/')
                    .next()
                    .or_else(|| att.path.rsplit(['/', '\\']).next())
                    .unwrap_or("");
                let abs = self.resolve_chat_attachment(stored).ok().map(|(p, _)| p);
                (att.clone(), abs)
            })
            .collect();

        // Resolve explicit `@<thread>` cross-thread references through PrivacyGate before locking `st`
        let mut bridged_thread_blocks: Vec<String> = Vec::new();
        for ref_sid in Self::extract_referenced_thread_ids(clean) {
            if ref_sid == session_id {
                continue;
            }
            if let Ok(digest_val) = self.build_thread_bridge_digest(&ref_sid, 2800) {
                let title = digest_val
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&ref_sid);
                let digest_txt = digest_val
                    .get("digest")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if !digest_txt.is_empty() {
                    bridged_thread_blocks.push(format!(
                        "### 引用会话：{} (`{}`)\n{}",
                        title, ref_sid, digest_txt
                    ));
                }
            }
        }

        let (acp_sid, outbound, serialized, immediate_title_job) = {
            let mut st = live.state.lock().await;
            if let Some(ref handle) = st.active_turn {
                if !handle.is_finished() {
                    return Err(SupervisorError::bad_request(
                        "当前会话正在生成回复，请等待完成或先点击「打断」。",
                    ));
                }
            }
            if st.internal_capture_active {
                return Err(SupervisorError::bad_request(
                    "当前会话正在提炼上下文交接摘要，请稍候完成。",
                ));
            }
            if let Some(sid) = step_id.filter(|s| !s.trim().is_empty()) {
                st.record.step_id = Some(sid.to_string());
            }
            st.rejection_streak.clear();
            st.cancel_requested_at = None;
            st.suppress_autonomous_until = None;
            st.last_turn_rationale = None;
            st.last_assistant_reply.clear();
            st.last_activity = Instant::now();
            st.turn_index = st.turn_index.saturating_add(1);
            let lower_clean = clean.to_ascii_lowercase();
            if (lower_clean == "/compact" || lower_clean.starts_with("/compact "))
                && st.pending_explicit_native_compact.is_none()
                && st
                    .native_slash_commands
                    .iter()
                    .any(|c| c.eq_ignore_ascii_case("compact"))
            {
                let before_tok = effective_context_used(&st.record.usage).map(|(u, _)| u);
                st.native_compacting = true;
                st.compaction_summary_buf.clear();
                st.compaction_before_tokens = before_tok;
                st.pending_explicit_native_compact = Some(before_tok);
                let _ = live.stream_tx.send(json!({
                    "type": "compaction_state",
                    "status": "in_progress",
                    "before_tokens": before_tok,
                }));
            }
            if st.first_user_prompt.is_empty()
                || (!is_substantive_title_prompt(&st.first_user_prompt)
                    && is_substantive_title_prompt(clean))
            {
                st.first_user_prompt = truncate_clean(clean, 600);
            }
            let title_job = if st.auto_title_enabled
                && !st.title_manually_set
                && !st.title_ai_generated
                && !st.title_auto_in_flight
                && st.turn_index <= 2
                && is_substantive_title_prompt(clean)
            {
                st.title_auto_in_flight = true;
                Some((
                    st.record.session_id.clone(),
                    st.record.provider_id.clone(),
                    PathBuf::from(
                        st.record
                            .worktree_path
                            .as_deref()
                            .or(st.record.cwd.as_deref())
                            .unwrap_or_else(|| self.data_dir.to_str().unwrap_or(".")),
                    ),
                    st.record.project_id.clone(),
                    st.first_user_prompt.clone(),
                ))
            } else {
                None
            };
            let step_clone = st.record.step_id.clone();
            self.persist_and_emit(
                &live,
                &st.record,
                "user_message",
                json!({
                    "text": clean,
                    "step_id": step_clone,
                    "attachments": attachments,
                }),
            );
            let focus_hint = st
                .record
                .step_id
                .as_deref()
                .map(|s| format!("[当前聚焦节点: {}]\n", s))
                .unwrap_or_default();
            let base_text = if clean.is_empty() {
                "请查看附带的图片并结合上下文分析。"
            } else {
                clean
            };
            let mut body_with_refs = base_text.to_string();
            if !resolved_attachments.is_empty() {
                let lines: Vec<String> = resolved_attachments
                    .iter()
                    .filter_map(|(att, abs_opt)| {
                        abs_opt.as_ref().map(|p| {
                            format!("- {} ({})", norm_slash(p), att.mime_type)
                        })
                    })
                    .collect();
                if !lines.is_empty() {
                    body_with_refs.push_str(&format!(
                        "\n\n[用户附带图片 ({} 张)]\n{}",
                        lines.len(),
                        lines.join("\n")
                    ));
                }
            }
            if !bridged_thread_blocks.is_empty() {
                body_with_refs.push_str(&format!(
                    "\n\n[跨会话引用上下文（已脱敏，仅供本轮参考）]\n{}",
                    bridged_thread_blocks.join("\n\n")
                ));
            }
            let outbound = if !st.context_sent {
                st.context_sent = true;
                format!(
                    "{}\n---\n操作员消息：\n{}{}",
                    st.context_preamble, focus_hint, body_with_refs
                )
            } else {
                format!("{}{}", focus_hint, body_with_refs)
            };
            st.turn_started_at = Some(Instant::now());
            st.speed_meter.start_turn_at(Instant::now());
            st.prev_turn_usage_snapshot = None;
            st.record.status = "RUNNING".to_string();
            let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
            let _ = live
                .stream_tx
                .send(json!({ "type": "status", "status": "RUNNING" }));
            self.publish_global_status(&st.record);
            (
                st.record.acp_session_id.clone().unwrap_or_default(),
                outbound,
                Self::serialize_session(&st.record, Some(&live), Some(&st)),
                title_job,
            )
        };
        *live.conn.last_activity.lock().await = Instant::now();
        if let Some((sid_t, pid_t, cwd_t, proj_t, prompt_t)) = immediate_title_job {
            self.spawn_auto_title_task(sid_t, pid_t, cwd_t, proj_t, prompt_t, None);
        }

        let weak_self = self.self_weak.lock().await.clone();
        let live_turn = Arc::clone(&live);
        let handle = tokio::spawn(async move {
            let mut blocks = vec![json!({ "type": "text", "text": outbound })];
            if !resolved_attachments.is_empty() && live_turn.conn.client.supports_image().await {
                for (att, abs_opt) in &resolved_attachments {
                    if let Some(p) = abs_opt {
                        if let Ok(bytes) = fs::read(p) {
                            if bytes.len() <= 12 * 1024 * 1024 {
                                blocks.push(json!({
                                    "type": "image",
                                    "data": crate::acp::base64_encode(&bytes),
                                    "mimeType": att.mime_type,
                                }));
                            }
                        }
                    }
                }
            }
            let res = live_turn
                .conn
                .client
                .prompt_blocks(&acp_sid, blocks, None)
                .await;
            let Some(mgr) = weak_self.upgrade() else {
                return;
            };
            *live_turn.conn.last_activity.lock().await = Instant::now();
            let mut st = live_turn.state.lock().await;
            st.last_activity = Instant::now();
            mgr.flush_buffers(&live_turn, &mut st);
            match res {
                Ok(val) => {
                    let _turn_started_at = st.turn_started_at.take();
                    let mut speed_meter = std::mem::take(&mut st.speed_meter);

                    let mut next = st.record.usage.as_object().cloned().unwrap_or_default();
                    let mut usage_changed = false;
                    let mut upstream_had_tps = false;
                    if let Some(usage_obj) = val.get("usage").filter(|v| v.is_object()) {
                        upstream_had_tps = usage_obj
                            .get("tokens_per_sec")
                            .or_else(|| usage_obj.get("tokensPerSec"))
                            .and_then(|v| v.as_f64())
                            .map(|v| v.is_finite() && v > 0.0)
                            .unwrap_or(false);
                        usage_changed |= merge_acp_usage_with_step_delta(
                            &mut next,
                            usage_obj,
                            true,
                            &mut st.prev_turn_usage_snapshot,
                        );
                    }
                    usage_changed |= enrich_dsh_projcache_usage(
                        &mut next,
                        &st.record.provider_id,
                        Some(acp_sid.as_str()),
                    );
                    if !upstream_had_tps {
                        let reported_out = next
                            .get("last_turn_output_tokens")
                            .and_then(|v| v.as_u64())
                            .filter(|&n| n > 0);
                        let reported_thought = next
                            .get("last_turn_thought_tokens")
                            .and_then(|v| v.as_u64())
                            .filter(|&n| n > 0);
                        let thought_included = next
                            .get("last_turn_thought_included_in_output")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let reported_in = next
                            .get("last_turn_input_tokens")
                            .and_then(|v| v.as_u64());
                        let reported_total = next
                            .get("last_turn_total_tokens")
                            .and_then(|v| v.as_u64());
                        let has_reported = reported_out.is_some() || reported_thought.is_some();
                        let effective_out = speed_meter.effective_output_tokens(
                            reported_out,
                            reported_thought,
                            thought_included,
                            reported_in,
                            reported_total,
                        );
                        if let Some(tps) = speed_meter.finalize_tps_with_breakdown_at(
                            if has_reported { Some(effective_out) } else { None },
                            reported_thought,
                            Instant::now(),
                        ) {
                            next.insert("tokens_per_sec".to_string(), json!(tps));
                            usage_changed = true;
                        }
                    }
                    if usage_changed {
                        let silent_drop = reconcile_post_usage_compaction(&mut next, &mut st);
                        st.record.usage = Value::Object(next);
                        let _ = store::save_supervisor_session(&mgr.data_dir, &mut st.record);
                        let _ = live_turn.stream_tx.send(json!({
                            "type": "usage",
                            "usage": st.record.usage,
                        }));
                        if let Some((before_val, after_val)) = silent_drop {
                            mgr.persist_and_emit(
                                &live_turn,
                                &st.record,
                                "native_compacted",
                                json!({
                                    "source": "detected_drop",
                                    "before_tokens": before_val,
                                    "after_tokens": after_val,
                                }),
                            );
                        }
                    }
                    // DSH flushes `session_projcache` asynchronously with a short debounce;
                    // schedule one lightweight post-turn check so final-step cache stats
                    // appear immediately even on single-step turns.
                    if is_dsh_provider(&st.record.provider_id) {
                        let weak_post = Arc::downgrade(&mgr);
                        let live_post = Arc::clone(&live_turn);
                        let acp_sid_post = acp_sid.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(400)).await;
                            let Some(mgr_post) = weak_post.upgrade() else {
                                return;
                            };
                            let mut st_post = live_post.state.lock().await;
                            let mut next_post = st_post
                                .record
                                .usage
                                .as_object()
                                .cloned()
                                .unwrap_or_default();
                            if enrich_dsh_projcache_usage(
                                &mut next_post,
                                &st_post.record.provider_id,
                                Some(acp_sid_post.as_str()),
                            ) {
                                let post_drop =
                                    reconcile_post_usage_compaction(&mut next_post, &mut st_post);
                                st_post.record.usage = Value::Object(next_post);
                                let _ = store::save_supervisor_session(
                                    &mgr_post.data_dir,
                                    &mut st_post.record,
                                );
                                let _ = live_post.stream_tx.send(json!({
                                    "type": "usage",
                                    "usage": st_post.record.usage,
                                }));
                                if let Some((before_val, after_val)) = post_drop {
                                    mgr_post.persist_and_emit(
                                        &live_post,
                                        &st_post.record,
                                        "native_compacted",
                                        json!({
                                            "source": "detected_drop",
                                            "before_tokens": before_val,
                                            "after_tokens": after_val,
                                        }),
                                    );
                                }
                            }
                        });
                    }
                    // Drain any orphaned/timed-out pending permissions left behind when
                    // the agent abandoned a permission request and completed the turn, so
                    // zombie cards never remain stuck on READY sessions or in /api/inbox.
                    if !st.pending_permissions.is_empty() {
                        let orphaned: Vec<(String, PendingPermissionEntry)> =
                            st.pending_permissions.drain().collect();
                        for (req_id, mut perm) in orphaned {
                            if let Some(tx) = perm.tx.take() {
                                let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                            }
                            mgr.persist_and_emit(
                                &live_turn,
                                &st.record,
                                "permission_decision",
                                json!({
                                    "request_id": req_id,
                                    "tool_call_id": perm.public.tool_call_id,
                                    "tool_title": perm.public.tool_title,
                                    "decision": "expired",
                                    "actor": "turn_ended",
                                }),
                            );
                        }
                        mgr.publish_inbox_updated("turn_ended", &st.record.session_id);
                    }
                    let stop_reason = val
                        .get("stopReason")
                        .and_then(|v| v.as_str())
                        .unwrap_or("end_turn");
                    let sr_low = stop_reason.to_ascii_lowercase();
                    let bg_final = if sr_low.contains("cancel")
                        || sr_low.contains("stop")
                        || sr_low.contains("interrupt")
                    {
                        "stopped"
                    } else {
                        "completed"
                    };
                    mgr.settle_session_acp_bg_tasks(&st.record.session_id, Some(&live_turn), bg_final);
                    if let Some(before_tok) = st.pending_explicit_native_compact.take() {
                        st.native_compacting = false;
                        st.compaction_before_tokens = None;
                        if bg_final == "completed" {
                            let cur_after = effective_context_used(&st.record.usage).map(|(u, _)| u);
                            // Engines that run `/compact` silently (e.g. `agy-acp`) often report the
                            // summarization turn's own usage (old_history + summary_output >= before)
                            // on `turn_end`, while the actual compacted window is only observable on
                            // the *next* user turn. Only lock `after_tokens` immediately when the
                            // context genuinely shrank (>=10% and >=2K); otherwise clear stale `used`
                            // and set `compacted: true` so the next turn backfills the true length
                            // without triggering a duplicate `detected_drop` event.
                            let genuinely_shrunk = match (before_tok, cur_after) {
                                (Some(b), Some(a)) => {
                                    b >= 5_000
                                        && a < b
                                        && b.saturating_sub(a) >= 2_000
                                        && a.saturating_mul(100) <= b.saturating_mul(90)
                                }
                                _ => false,
                            };
                            let recorded_after = if genuinely_shrunk { cur_after } else { None };
                            let mut next = st.record.usage.as_object().cloned().unwrap_or_default();
                            let prev_cnt = next
                                .get("compaction_count")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            next.insert("compaction_count".to_string(), json!(prev_cnt + 1));
                            next.insert("last_compacted_source".to_string(), json!("native_acp"));
                            if let Some(b) = before_tok {
                                next.insert("last_compacted_before_tokens".to_string(), json!(b));
                            }
                            if let Some(a) = recorded_after {
                                next.insert("last_compacted_after_tokens".to_string(), json!(a));
                                st.last_context_peak_tokens = a;
                            } else {
                                next.remove("used");
                                next.remove("last_step_input_tokens");
                                next.remove("last_turn_input_tokens");
                                next.remove("last_compacted_after_tokens");
                                next.insert("compacted".to_string(), json!(true));
                                st.last_context_peak_tokens = 0;
                            }
                            st.record.usage = Value::Object(next);
                            let _ = store::save_supervisor_session(&mgr.data_dir, &mut st.record);
                            let _ = live_turn.stream_tx.send(json!({
                                "type": "usage",
                                "usage": st.record.usage,
                            }));
                            let _ = live_turn.stream_tx.send(json!({
                                "type": "compaction_state",
                                "status": "completed",
                                "before_tokens": before_tok,
                                "after_tokens": recorded_after,
                            }));
                            let native_raw_summary = {
                                let from_buf = std::mem::take(&mut st.compaction_summary_buf);
                                if from_buf.trim().chars().count() >= 20 {
                                    from_buf.trim().to_string()
                                } else if st.last_assistant_reply.trim().chars().count() >= 20 {
                                    st.last_assistant_reply.trim().to_string()
                                } else {
                                    String::new()
                                }
                            };
                            let (native_summary_preview, native_handoff_summary) =
                                if native_raw_summary.is_empty() {
                                    (None, None)
                                } else {
                                    let gate = PrivacyGate::from_data_dir(&mgr.data_dir)
                                        .with_source("原生上下文压缩");
                                    let safe = gate.sanitize_text(&native_raw_summary);
                                    (
                                        Some(safe.chars().take(480).collect::<String>()),
                                        Some(safe.chars().take(6000).collect::<String>()),
                                    )
                                };
                            mgr.persist_and_emit(
                                &live_turn,
                                &st.record,
                                "native_compacted",
                                json!({
                                    "source": "native_acp",
                                    "before_tokens": before_tok,
                                    "after_tokens": recorded_after,
                                    "summary": native_summary_preview,
                                    "handoff_summary": native_handoff_summary,
                                }),
                            );
                        } else {
                            let _ = live_turn.stream_tx.send(json!({
                                "type": "compaction_state",
                                "status": "failed",
                            }));
                        }
                    }
                    mgr.persist_and_emit(
                        &live_turn,
                        &st.record,
                        "turn_end",
                        json!({
                            "stop_reason": stop_reason,
                            "queue_rev": st.queue_rev,
                            "queued_count": st.prompt_queue.len(),
                            "queued_prompts": Self::serialize_queued_prompts(&st.prompt_queue),
                        }),
                    );
                    if st.record.status != "CLOSED" {
                        st.cancel_requested_at = None;
                        st.record.status = "READY".to_string();
                        let _ = store::save_supervisor_session(&mgr.data_dir, &mut st.record);
                        let _ = live_turn
                            .stream_tx
                            .send(json!({ "type": "status", "status": "READY" }));
                        mgr.publish_global_status(&st.record);
                    }
                    // Post-turn fallback auto-title (only for substantive prompts or image-only turns; never re-title short greetings like "你好").
                    let has_substantive_prompt =
                        is_substantive_title_prompt(&st.first_user_prompt);
                    let is_image_only_turn = st.first_user_prompt.trim().is_empty()
                        && st.last_assistant_reply.chars().count() >= 24;
                    let post_title_job = if st.auto_title_enabled
                        && !st.title_manually_set
                        && !st.title_ai_generated
                        && !st.title_auto_in_flight
                        && st.turn_index <= 2
                        && (has_substantive_prompt || is_image_only_turn)
                    {
                        st.title_auto_in_flight = true;
                        Some((
                            st.record.session_id.clone(),
                            st.record.provider_id.clone(),
                            PathBuf::from(
                                st.record
                                    .worktree_path
                                    .as_deref()
                                    .or(st.record.cwd.as_deref())
                                    .unwrap_or_else(|| mgr.data_dir.to_str().unwrap_or(".")),
                            ),
                            st.record.project_id.clone(),
                            st.first_user_prompt.clone(),
                            if st.last_assistant_reply.is_empty() {
                                None
                            } else {
                                Some(st.last_assistant_reply.clone())
                            },
                        ))
                    } else {
                        None
                    };
                    let cmp_cfg = crate::settings::load_context_compaction_config(&mgr.data_dir);
                    if cmp_cfg.get("auto_enabled").and_then(|v| v.as_bool()).unwrap_or(true) {
                        let threshold_pct = cmp_cfg
                            .get("threshold_pct")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(75) as f64;
                        let active_model = extract_model_label_from_config(&st.record.config_options);
                        let (inferred_size, inferred_auto_compact) =
                            infer_model_context_window_and_compact(
                                active_model.as_deref(),
                                &st.record.provider_id,
                            );
                        let eff_used = effective_context_used(&st.record.usage);
                        let eff_size = st
                            .record
                            .usage
                            .get("size")
                            .and_then(|v| v.as_u64())
                            .filter(|&n| n > 0)
                            .or(inferred_size);
                        let eff_auto_compact = st
                            .record
                            .usage
                            .get("auto_compact_threshold")
                            .and_then(|v| v.as_u64())
                            .filter(|&n| n > 0)
                            .or(inferred_auto_compact);
                        if let (Some((used_u64, used_src)), Some(size_u64)) = (eff_used, eff_size) {
                            let used = used_u64 as f64;
                            let size = size_u64 as f64;
                            let pct = (used * 100.0) / size;
                            let near_auto_compact = eff_auto_compact
                                .map(|thr| used_u64 * 100 >= thr.saturating_mul(85))
                                .unwrap_or(false);
                            if pct >= threshold_pct || near_auto_compact {
                                let rounded_pct = (pct * 10.0).round() / 10.0;
                                mgr.persist_and_emit(
                                    &live_turn,
                                    &st.record,
                                    "context_pressure",
                                    json!({
                                        "used": used_u64,
                                        "size": size_u64,
                                        "pct": rounded_pct,
                                        "used_pct": rounded_pct,
                                        "used_source": used_src,
                                        "auto_compact_threshold": eff_auto_compact,
                                        "threshold_pct": threshold_pct,
                                        "recommended_action": "compact",
                                    }),
                                );
                            }
                        }
                    }

                    let post_turn_ctx = PostTurnContext {
                        session_id: st.record.session_id.clone(),
                        scope_kind: st.record.scope_kind.clone(),
                        provider_id: st.record.provider_id.clone(),
                        project_id: st.record.project_id.clone(),
                        cwd: st.record.cwd.clone(),
                        worktree_path: st.record.worktree_path.clone(),
                        supervision_mode: st.record.supervision_mode.clone(),
                        permission_policy: st.record.permission_policy.clone(),
                        turn_index: st.turn_index,
                        last_assistant_reply: st.last_assistant_reply.clone(),
                    };
                    let stop_reason_lc = stop_reason.to_ascii_lowercase();
                    let was_cancelled = matches!(
                        stop_reason_lc.as_str(),
                        "cancelled" | "canceled" | "force_cancelled" | "stopped" | "interrupted"
                    );
                    let next_queued = if st.record.status == "READY"
                        && !was_cancelled
                        && !st.steering_in_flight
                    {
                        st.prompt_queue.pop_front()
                    } else {
                        None
                    };
                    if let Some(ref q) = next_queued {
                        st.queue_rev = st.queue_rev.saturating_add(1);
                        let snapshot = Self::serialize_queued_prompts(&st.prompt_queue);
                        mgr.persist_and_emit(
                            &live_turn,
                            &st.record,
                            "prompt_dequeued",
                            json!({
                                "queue_id": q.id,
                                "remaining_queue": st.prompt_queue.len(),
                                "queued_prompts": snapshot,
                                "queue_rev": st.queue_rev,
                            }),
                        );
                    }
                    let sid_for_queue = st.record.session_id.clone();

                    drop(st);
                    if let Some((sid_t, pid_t, cwd_t, proj_t, prompt_t, reply_t)) = post_title_job {
                        mgr.spawn_auto_title_task(sid_t, pid_t, cwd_t, proj_t, prompt_t, reply_t);
                    }
                    if post_turn_ctx.scope_kind == "thread" {
                        let hook_opt = mgr.post_turn_hook.lock().await.clone();
                        if let Some(hook_cb) = hook_opt {
                            tokio::spawn(async move {
                                hook_cb(post_turn_ctx).await;
                            });
                        }
                    }
                    if let Some(queued) = next_queued {
                        let mgr_q = Arc::clone(&mgr);
                        tokio::spawn(async move {
                            let _ = mgr_q
                                .send_prompt_with_mode_boxed(
                                    sid_for_queue,
                                    queued.text,
                                    queued.step_id,
                                    queued.refresh_snapshot,
                                    queued.attachments,
                                    Some("queue".to_string()),
                                )
                                .await;
                        });
                    }
                }
                Err(err) => {
                    st.turn_started_at = None;
                    st.speed_meter.reset();
                    if st.pending_explicit_native_compact.take().is_some() {
                        st.native_compacting = false;
                        st.compaction_before_tokens = None;
                        let _ = live_turn.stream_tx.send(json!({
                            "type": "compaction_state",
                            "status": "failed",
                        }));
                    }
                    if !st.pending_permissions.is_empty() {
                        let orphaned: Vec<(String, PendingPermissionEntry)> =
                            st.pending_permissions.drain().collect();
                        for (req_id, mut perm) in orphaned {
                            if let Some(tx) = perm.tx.take() {
                                let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                            }
                            mgr.persist_and_emit(
                                &live_turn,
                                &st.record,
                                "permission_decision",
                                json!({
                                    "request_id": req_id,
                                    "tool_call_id": perm.public.tool_call_id,
                                    "tool_title": perm.public.tool_title,
                                    "decision": "expired",
                                    "actor": "turn_error",
                                }),
                            );
                        }
                        mgr.publish_inbox_updated("turn_error", &st.record.session_id);
                    }
                    mgr.persist_and_emit(
                        &live_turn,
                        &st.record,
                        "error",
                        json!({ "error": err.message }),
                    );
                    if st.record.status != "CLOSED" {
                        let running = live_turn.conn.client.is_running();
                        st.record.status = if running {
                            "READY".to_string()
                        } else {
                            "ERROR".to_string()
                        };
                        st.record.error = if running {
                            None
                        } else {
                            Some(err.message.clone())
                        };
                        let _ = store::save_supervisor_session(&mgr.data_dir, &mut st.record);
                        let _ = live_turn.stream_tx.send(json!({
                            "type": "status",
                            "status": st.record.status,
                            "error": err.message,
                        }));
                        mgr.publish_global_status(&st.record);
                    }
                }
            }
        });
        live.state.lock().await.active_turn = Some(handle);
        Ok(serialized)
        })
    }

    pub async fn cancel_turn(&self, session_id: &str) -> Result<Value, SupervisorError> {
        self.cancel_turn_with_options(session_id, false).await
    }

    /// Cancels an active turn — covering three real-world cases:
    /// 1. **Autonomous background round** (e.g. DSH `goal-round-driver` continuing after
    ///    `session/prompt` already returned `end_turn`): sends `session/cancel` to abort the
    ///    autonomous agent round, suppresses late trailing chunks, and emits `turn_end` + `READY`
    ///    so the UI unlocks immediately instead of staying stuck forever.
    /// 2. **Graceful first-click cancel** (`force == false`) on an in-flight `session/prompt`:
    ///    sends `session/cancel`, cancels pending permissions, emits `cancel_requested`, and runs
    ///    a 4s watchdog that re-sends cancel + notifies `cancel_slow` if the engine hangs.
    /// 3. **Force interrupt** (`force == true`, e.g. second click while stopping): aborts the
    ///    in-flight `active_turn`, resets the wedged ACP session so the next message cleanly
    ///    auto-resumes, emits `turn_end (force_cancelled)` + `READY`, and immediately unblocks UI.
    pub async fn cancel_turn_with_options(
        &self,
        session_id: &str,
        force: bool,
    ) -> Result<Value, SupervisorError> {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        let Some(live) = live_opt else {
            if let Some(mut rec) = store::get_supervisor_session(&self.data_dir, session_id)
                .map_err(SupervisorError::internal)?
            {
                if rec.status == "RUNNING" || rec.status == "WAITING_PERMISSION" {
                    rec.status = "CLOSED".to_string();
                    let _ = store::save_supervisor_session(&self.data_dir, &mut rec);
                    self.publish_global_status(&rec);
                }
                let mut val = Self::serialize_session(&rec, None, None);
                if let Some(m) = val.as_object_mut() {
                    m.insert("settled".to_string(), json!(true));
                }
                return Ok(val);
            }
            return Err(SupervisorError::not_found(format!(
                "Supervisor session '{}' is not active/connected",
                session_id
            )));
        };

        let (acp_sid, has_inflight_prompt, turn_idx) = {
            let mut st = live.state.lock().await;
            let entries: Vec<(String, PendingPermissionEntry)> =
                st.pending_permissions.drain().collect();
            let had_perms = !entries.is_empty();
            for (req_id, mut perm) in entries {
                if let Some(tx) = perm.tx.take() {
                    let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                }
                self.persist_and_emit(
                    &live,
                    &st.record,
                    "permission_decision",
                    json!({
                        "request_id": req_id,
                        "tool_call_id": perm.public.tool_call_id,
                        "tool_title": perm.public.tool_title,
                        "decision": "cancelled",
                        "actor": "human_cancel",
                    }),
                );
            }
            if had_perms {
                self.publish_inbox_updated("session_cancelled", &st.record.session_id);
            }
            let inflight = st
                .active_turn
                .as_ref()
                .map(|h| !h.is_finished())
                .unwrap_or(false);
            if inflight && !force {
                st.cancel_requested_at = Some(Instant::now());
            }
            (
                st.record.acp_session_id.clone().unwrap_or_default(),
                inflight,
                st.turn_index,
            )
        };

        if !acp_sid.is_empty() && live.conn.client.is_running() {
            let _ = live.conn.client.cancel(&acp_sid).await;
        }

        // Case 1: No `session/prompt` in flight (e.g. DSH autonomous Goal Round after turn_end)
        if !has_inflight_prompt {
            tokio::time::sleep(Duration::from_millis(160)).await;
            let mut st = live.state.lock().await;
            st.cancel_requested_at = None;
            st.suppress_autonomous_until = Some(Instant::now() + Duration::from_secs(4));
            self.flush_buffers(&live, &mut st);
            self.settle_session_acp_bg_tasks(&st.record.session_id, Some(&live), "stopped");
            self.persist_and_emit(
                &live,
                &st.record,
                "turn_end",
                json!({
                    "stop_reason": "cancelled",
                    "autonomous": true,
                    "queue_rev": st.queue_rev,
                    "queued_count": st.prompt_queue.len(),
                    "queued_prompts": Self::serialize_queued_prompts(&st.prompt_queue),
                }),
            );
            if st.record.status != "CLOSED" {
                st.record.status = "READY".to_string();
                let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
            }
            let _ = live
                .stream_tx
                .send(json!({ "type": "status", "status": st.record.status }));
            self.publish_global_status(&st.record);
            let mut val = Self::serialize_session(&st.record, Some(&live), Some(&st));
            if let Some(m) = val.as_object_mut() {
                m.insert("settled".to_string(), json!(true));
                m.insert("cancelled_autonomous".to_string(), json!(true));
            }
            return Ok(val);
        }

        // Case 2: Force interrupt an unresponsive in-flight turn (2nd Stop click)
        if force {
            let mut rec_snapshot = {
                let mut st = live.state.lock().await;
                if let Some(handle) = st.active_turn.take() {
                    handle.abort();
                }
                st.cancel_requested_at = None;
                st.suppress_autonomous_until = Some(Instant::now() + Duration::from_secs(4));
                self.flush_buffers(&live, &mut st);
                self.settle_session_acp_bg_tasks(&st.record.session_id, Some(&live), "stopped");
                self.persist_and_emit(
                    &live,
                    &st.record,
                    "turn_end",
                    json!({
                        "stop_reason": "force_cancelled",
                        "queue_rev": st.queue_rev,
                        "queued_count": st.prompt_queue.len(),
                        "queued_prompts": Self::serialize_queued_prompts(&st.prompt_queue),
                    }),
                );
                st.record.status = "READY".to_string();
                let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                st.record.clone()
            };

            self.live.lock().await.remove(session_id);
            if !acp_sid.is_empty() {
                live.conn.acp_to_sup.lock().await.remove(&acp_sid);
                let _ = tokio::time::timeout(
                    Duration::from_millis(1500),
                    live.conn.client.close_session(&acp_sid),
                )
                .await;
            }
            if !live.conn.multiplex {
                live.conn.client.close().await;
            }

            let _ = live.stream_tx.send(json!({
                "type": "status",
                "status": "READY",
                "live": false,
                "force_cancelled": true,
            }));
            rec_snapshot.status = "READY".to_string();
            self.publish_global_status(&rec_snapshot);
            let mut val = Self::serialize_session(&rec_snapshot, None, None);
            if let Some(m) = val.as_object_mut() {
                m.insert("settled".to_string(), json!(true));
                m.insert("force_cancelled".to_string(), json!(true));
            }
            return Ok(val);
        }

        // Case 3: Graceful 1st-click cancel on in-flight `session/prompt` + 4s escalation watchdog
        let _ = live.stream_tx.send(json!({
            "type": "cancel_requested",
            "force_available": true,
        }));
        let weak_wd = self.self_weak.lock().await.clone();
        let live_wd = Arc::clone(&live);
        let acp_sid_wd = acp_sid.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(4)).await;
            if weak_wd.upgrade().is_none() {
                return;
            }
            let still_stuck = {
                let st = live_wd.state.lock().await;
                st.turn_index == turn_idx
                    && st.cancel_requested_at.is_some()
                    && st
                        .active_turn
                        .as_ref()
                        .map(|h| !h.is_finished())
                        .unwrap_or(false)
            };
            if still_stuck {
                if !acp_sid_wd.is_empty() && live_wd.conn.client.is_running() {
                    let _ = live_wd.conn.client.cancel(&acp_sid_wd).await;
                }
                let _ = live_wd.stream_tx.send(json!({
                    "type": "cancel_slow",
                    "force_available": true,
                    "message": "引擎仍在执行中，再点一次红色停止按钮可强制中断",
                }));
            }
        });

        let st = live.state.lock().await;
        let mut val = Self::serialize_session(&st.record, Some(&live), Some(&st));
        if let Some(m) = val.as_object_mut() {
            m.insert("settled".to_string(), json!(false));
            m.insert("force_available".to_string(), json!(true));
        }
        Ok(val)
    }

    pub async fn set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<Value, SupervisorError> {
        let live = self
            .live
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                SupervisorError::not_found(format!(
                    "Supervisor session '{}' is not active/connected",
                    session_id
                ))
            })?;
        let acp_sid = {
            let st = live.state.lock().await;
            let matches = st
                .record
                .config_options
                .as_array()
                .map(|arr| {
                    arr.iter().any(|opt| {
                        opt.get("id").and_then(|v| v.as_str()) == Some(config_id)
                            && opt.get("currentValue").and_then(|v| v.as_str()) == Some(value)
                    })
                })
                .unwrap_or(false);
            if matches {
                return Ok(Self::serialize_session(&st.record, Some(&live), Some(&st)));
            }
            st.record.acp_session_id.clone().unwrap_or_default()
        };
        if acp_sid.is_empty() {
            return Err(SupervisorError::bad_request(
                "ACP session is not initialized",
            ));
        }
        let res = live
            .conn
            .client
            .set_config_option(&acp_sid, config_id, value, Duration::from_secs(15))
            .await
            .map_err(|e| SupervisorError::from_acp("Failed to set config option", e))?;
        let mut st = live.state.lock().await;
        let is_model_change = config_id.eq_ignore_ascii_case("model")
            || st
                .record
                .config_options
                .as_array()
                .map(|arr| {
                    arr.iter().any(|opt| {
                        opt.get("id").and_then(|v| v.as_str()) == Some(config_id)
                            && opt.get("category").and_then(|v| v.as_str()) == Some("model")
                    })
                })
                .unwrap_or(false);
        let mut usage_reset_for_model = false;
        if is_model_change {
            // Native context occupancy survives model switches within the same session,
            // but the previous model's window size & auto-compact threshold do not.
            if let Some(obj) = st.record.usage.as_object_mut() {
                let removed_size = obj.remove("size").is_some();
                let removed_thr = obj.remove("auto_compact_threshold").is_some();
                usage_reset_for_model = removed_size || removed_thr;
            }
        }
        if let Some(opts) = res.get("configOptions").filter(|v| v.is_array()) {
            st.record.config_options = opts.clone();
            Self::save_provider_config_cache(&self.data_dir, &st.record.provider_id, opts);
            let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
            let _ = live.stream_tx.send(json!({
                "type": "config_options",
                "config_options": opts,
            }));
        } else if usage_reset_for_model {
            let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
        }
        if usage_reset_for_model {
            let _ = live.stream_tx.send(json!({
                "type": "usage",
                "usage": st.record.usage,
            }));
        }
        Ok(Self::serialize_session(&st.record, Some(&live), Some(&st)))
    }

    /// Extracts up to 3 referenced thread IDs from explicit `- 引用历史会话: \`<id>\`` context
    /// bullets generated by `@<thread>` mentions in `AgentComposer`.
    pub(super) fn extract_referenced_thread_ids(text: &str) -> Vec<String> {
        let mut ids: Vec<String> = Vec::new();
        if !text.starts_with("【附加聚焦上下文】") {
            return ids;
        }
        for line in text.lines().skip(1) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                break;
            }
            if !trimmed.starts_with("- ") {
                if trimmed.starts_with("```") || line.starts_with("  ") {
                    continue;
                }
                break;
            }
            if let Some(rest) = trimmed
                .strip_prefix("- 引用历史会话:")
                .or_else(|| trimmed.strip_prefix("- 引用会话:"))
            {
                let rest = rest.trim();
                if let Some(after_tick) = rest.strip_prefix('`') {
                    if let Some((raw_id, _)) = after_tick.split_once('`') {
                        let clean_id = raw_id.trim();
                        if !clean_id.is_empty()
                            && clean_id.len() <= 96
                            && !ids.iter().any(|x| x == clean_id)
                        {
                            ids.push(clean_id.to_string());
                            if ids.len() >= 3 {
                                break;
                            }
                        }
                    }
                }
            }
        }
        ids
    }

    /// Builds a bounded, PrivacyGate-sanitized digest of a thread for explicit `@<thread>`
    /// cross-thread bridging or one-way read-only Side Question context borrowing.
    pub fn build_thread_bridge_digest(
        &self,
        session_id: &str,
        max_chars: usize,
    ) -> Result<Value, SupervisorError> {
        let rec = store::get_supervisor_session(&self.data_dir, session_id)
            .map_err(SupervisorError::internal)?
            .ok_or_else(|| {
                SupervisorError::not_found(format!(
                    "Supervisor session not found: {}",
                    session_id
                ))
            })?;
        let budget = max_chars.clamp(600, 8000);
        let gate = PrivacyGate::from_data_dir(&self.data_dir).with_source("跨会话上下文引用");
        let (events, _, _) =
            store::list_latest_supervisor_events(&self.data_dir, &rec.session_id, 240)
                .unwrap_or_default();

        let mut boundary_idx: Option<usize> = None;
        let mut boundary_summary: Option<String> = None;
        for (idx, ev) in events.iter().enumerate() {
            if ev.kind == "session_compacted" || ev.kind == "native_compacted" {
                if let Some(s) = ev
                    .payload
                    .get("handoff_summary")
                    .or_else(|| ev.payload.get("summary"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| s.chars().count() >= 20)
                {
                    boundary_idx = Some(idx);
                    boundary_summary = Some(gate.sanitize_text(s));
                }
            }
        }
        let active_events = match boundary_idx {
            Some(idx) => &events[idx + 1..],
            None => &events[..],
        };

        let mut touched_files: Vec<String> = Vec::new();
        let mut dialogue: Vec<(&'static str, String)> = Vec::new();
        let mut user_turns = 0usize;
        for ev in active_events {
            match ev.kind.as_str() {
                "user_message" => {
                    let txt = ev.payload.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let lower = txt.to_ascii_lowercase();
                    if !txt.is_empty() && lower != "/compact" && !lower.starts_with("/compact ") {
                        user_turns += 1;
                        let safe = gate.sanitize_text(txt);
                        dialogue.push(("用户", safe.chars().take(600).collect()));
                    }
                }
                "assistant_message" => {
                    let txt = ev.payload.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !txt.is_empty() {
                        let safe = gate.sanitize_text(txt);
                        dialogue.push(("助手", safe.chars().take(900).collect()));
                    }
                }
                "tool_call" => {
                    let raw_input = ev.payload.get("raw_input").or_else(|| ev.payload.get("rawInput"));
                    if let Some(ri) = raw_input {
                        for p in crate::supervisor::permissions::extract_candidate_paths(ri) {
                            let clean_p = gate.sanitize_text(&p);
                            if !clean_p.is_empty() {
                                if let Some(pos) = touched_files.iter().position(|x| x == &clean_p) {
                                    touched_files.remove(pos);
                                }
                                touched_files.push(clean_p);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        if touched_files.len() > 12 {
            let drop_n = touched_files.len() - 12;
            touched_files.drain(0..drop_n);
        }
        touched_files.reverse();

        let goal = store::find_first_substantive_user_goal(&self.data_dir, &rec.session_id)
            .map(|g| gate.sanitize_text(&g).chars().take(280).collect::<String>());

        let mut sections: Vec<String> = Vec::new();
        if let Some(ref g) = goal {
            if !g.trim().is_empty() {
                sections.push(format!("- 核心目标：{}", g.replace('\n', " ")));
            }
        }
        if let Some(ref bsum) = boundary_summary {
            sections.push(format!(
                "- 阶段交接摘要：\n{}",
                bsum.chars().take(1200).collect::<String>()
            ));
        }
        if !touched_files.is_empty() {
            sections.push(format!("- 近期涉及文件：{}", touched_files.join(", ")));
        }

        let head = sections.join("\n");
        let mut used = head.chars().count();
        let mut tail_rev: Vec<String> = Vec::new();
        for (role, body) in dialogue.iter().rev().take(6) {
            let line = format!("【{}】{}", role, body);
            let len = line.chars().count() + 1;
            if used + len > budget && !tail_rev.is_empty() {
                break;
            }
            used += len;
            tail_rev.push(line);
        }
        tail_rev.reverse();
        let mut digest = head;
        if !tail_rev.is_empty() {
            if !digest.is_empty() {
                digest.push_str("\n\n最近对话摘录：\n");
            }
            digest.push_str(&tail_rev.join("\n"));
        }
        let digest_clipped: String = digest.chars().take(budget).collect();

        Ok(json!({
            "ok": true,
            "session_id": rec.session_id,
            "title": gate.sanitize_text(&rec.title),
            "project_id": rec.project_id,
            "turns_count": user_turns,
            "touched_files": touched_files,
            "digest": digest_clipped,
            "_engine": "rust-native",
        }))
    }

    /// Non-destructively forks an existing thread (entire thread or up to `up_to_seq`) into a
    /// brand-new thread that inherits display history and a PrivacyGate-sanitized handoff
    /// preamble while leaving the original thread completely untouched.
    pub async fn fork_session(
        &self,
        source_session_id: &str,
        up_to_seq: Option<i64>,
        title: Option<&str>,
        provider_id_override: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        let live_opt = self.live.lock().await.get(source_session_id).cloned();
        let source_rec = if let Some(ref live) = live_opt {
            live.state.lock().await.record.clone()
        } else {
            store::get_supervisor_session(&self.data_dir, source_session_id)
                .map_err(SupervisorError::internal)?
                .ok_or_else(|| {
                    SupervisorError::not_found(format!(
                        "Supervisor session not found: {}",
                        source_session_id
                    ))
                })?
        };

        let target_provider_id = match provider_id_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(pid) => pid.to_string(),
            None => source_rec.provider_id.clone(),
        };
        let same_provider = target_provider_id == source_rec.provider_id;
        let desired_configs = if same_provider {
            Self::extract_config_selections(&source_rec.config_options)
        } else {
            Vec::new()
        };

        let spec = self.find_provider_spec(&target_provider_id)?;
        let eff_raw = source_rec
            .worktree_path
            .as_deref()
            .or(source_rec.cwd.as_deref())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.data_dir.clone());
        let effective_cwd = if eff_raw.is_dir() {
            fs::canonicalize(&eff_raw).unwrap_or(eff_raw)
        } else {
            self.data_dir.clone()
        };

        // Load durable source events up to `up_to_seq` via pagination (max 4000 events)
        let mut all_source_events = Vec::new();
        let mut cursor_seq: i64 = 0;
        loop {
            let batch = store::list_supervisor_events(
                &self.data_dir,
                source_session_id,
                cursor_seq,
                1000,
            )
            .map_err(SupervisorError::internal)?;
            if batch.is_empty() {
                break;
            }
            let last_seq = batch.last().map(|e| e.seq).unwrap_or(cursor_seq);
            let mut reached_cap = false;
            for ev in batch {
                if let Some(max_seq) = up_to_seq {
                    if ev.seq > max_seq {
                        reached_cap = true;
                        break;
                    }
                }
                if matches!(
                    ev.kind.as_str(),
                    "user_message"
                        | "assistant_message"
                        | "thought"
                        | "tool_call"
                        | "tool_call_update"
                        | "session_compacted"
                        | "native_compacted"
                        | "provider_switched"
                        | "worktree_switched"
                        | "turn_cancelled"
                        | "thread_forked"
                ) {
                    all_source_events.push(ev);
                }
            }
            if reached_cap || all_source_events.len() >= 4000 || last_seq <= cursor_seq {
                break;
            }
            cursor_seq = last_seq;
        }

        let new_sid = format!("thr_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let new_title = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(120).collect::<String>())
            .unwrap_or_else(|| {
                let base = source_rec.title.trim();
                let prefix = if base.is_empty() { "分支会话" } else { base };
                format!("{} · 分支", prefix.chars().take(100).collect::<String>())
            });
        let now = now_iso_utc();
        let mut new_rec = SupervisorSessionRow {
            session_id: new_sid.clone(),
            run_id: None,
            step_id: None,
            scope_kind: "thread".to_string(),
            title: new_title,
            project_id: source_rec.project_id.clone(),
            cwd: Some(norm_slash(&effective_cwd)),
            worktree_path: source_rec.worktree_path.clone(),
            provider_id: target_provider_id.clone(),
            acp_session_id: None,
            status: "CONNECTING".to_string(),
            permission_policy: source_rec.permission_policy.clone(),
            supervision_mode: source_rec.supervision_mode.clone(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: now.clone(),
            updated_at: now,
            closed_at: None,
        };
        store::save_supervisor_session(&self.data_dir, &mut new_rec)
            .map_err(SupervisorError::internal)?;

        let mut copied_events = 0usize;
        for ev in &all_source_events {
            let _ = store::append_supervisor_event(
                &self.data_dir,
                &new_sid,
                ev.run_id.as_deref(),
                ev.step_id.as_deref(),
                &ev.kind,
                &ev.payload,
            );
            copied_events += 1;
        }
        let fork_note = match up_to_seq {
            Some(seq) => format!(
                "从会话「{}」(#{} 处) 非破坏性分叉继续探索，原会话保持不变。",
                source_rec.title, seq
            ),
            None => format!(
                "从会话「{}」非破坏性分叉继续探索，原会话保持不变。",
                source_rec.title
            ),
        };
        let _ = store::append_supervisor_event(
            &self.data_dir,
            &new_sid,
            None,
            None,
            "thread_forked",
            &json!({
                "source_session_id": source_rec.session_id,
                "source_title": source_rec.title,
                "up_to_seq": up_to_seq,
                "copied_events": copied_events,
            }),
        );

        let cfg_keep = crate::settings::load_context_compaction_config(&self.data_dir)
            .get("keep_recent_turns")
            .and_then(|v| v.as_u64())
            .unwrap_or(6) as usize;
        let pkt = self.build_compaction_packet_ex(
            &new_rec,
            &effective_cwd,
            if same_provider {
                None
            } else {
                Some(source_rec.provider_id.as_str())
            },
            cfg_keep.max(6),
            Some(&fork_note),
            None,
        );

        let conn = self
            .acquire_connection(&spec, &new_rec.supervision_mode)
            .await?;
        let mcp_servers = if spec.pass_mcp_servers && !spec.is_builtin_mock {
            self.build_mcp_servers(
                Some(&effective_cwd),
                &new_rec.supervision_mode,
                None,
                Some(&new_rec.session_id),
                Some(&spec.provider_id),
            )
            .await
        } else {
            json!([])
        };
        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));
        let acp_res = conn
            .client
            .new_session(&effective_cwd, mcp_servers, timeout)
            .await
            .map_err(|e| SupervisorError::from_acp("分叉创建新会话失败", e))?;

        let acp_sid = acp_res
            .get("sessionId")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_default();
        new_rec.acp_session_id = if acp_sid.is_empty() {
            None
        } else {
            Some(acp_sid.clone())
        };
        new_rec.agent_info = conn.client.agent_info().await;
        if let Some(opts) = acp_res.get("configOptions").filter(|v| v.is_array()) {
            new_rec.config_options = opts.clone();
        }
        if !acp_sid.is_empty() && !desired_configs.is_empty() {
            let current_new_configs = Self::extract_config_selections(&new_rec.config_options);
            for (cid, desired_val) in &desired_configs {
                if current_new_configs
                    .iter()
                    .any(|(nid, nval)| nid == cid && nval == desired_val)
                {
                    continue;
                }
                if let Ok(cfg_res) = conn
                    .client
                    .set_config_option(&acp_sid, cid, desired_val, Duration::from_secs(10))
                    .await
                {
                    if let Some(next_opts) = cfg_res.get("configOptions").filter(|v| v.is_array()) {
                        new_rec.config_options = next_opts.clone();
                    }
                }
            }
        }
        new_rec.status = "READY".to_string();
        store::save_supervisor_session(&self.data_dir, &mut new_rec)
            .map_err(SupervisorError::internal)?;

        let (stream_tx, _) = broadcast::channel(512);
        let live = Arc::new(LiveSession {
            conn: Arc::clone(&conn),
            stream_tx,
            state: Mutex::new(LiveSessionState {
                record: new_rec.clone(),
                context_preamble: pkt.preamble,
                context_sent: false,
                thought_buf: String::new(),
                thought_started_at: None,
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                turn_started_at: None,
                speed_meter: ActiveStreamSpeedMeter::default(),
                prev_turn_usage_snapshot: None,
                native_slash_commands: Vec::new(),
                native_compacting: false,
                internal_capture_active: false,
                internal_capture_buf: String::new(),
                compaction_summary_buf: String::new(),
                compaction_before_tokens: None,
                pending_explicit_native_compact: None,
                last_context_peak_tokens: 0,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
                last_activity: Instant::now(),
                auto_title_enabled: false,
                title_manually_set: true,
                title_ai_generated: false,
                title_auto_in_flight: false,
                first_user_prompt: String::new(),
                last_assistant_reply: String::new(),
                last_turn_rationale: None,
                prompt_queue: VecDeque::new(),
                queue_rev: 0,
                steering_in_flight: false,
            }),
        });
        if !acp_sid.is_empty() {
            conn.acp_to_sup
                .lock()
                .await
                .insert(acp_sid, new_sid.clone());
        }
        self.live.lock().await.insert(new_sid.clone(), live);
        self.publish_global_status(&new_rec);

        let mut detail = self.get_session_detail(&new_sid).await?;
        if let Some(obj) = detail.as_object_mut() {
            obj.insert(
                "fork".to_string(),
                json!({
                    "ok": true,
                    "source_session_id": source_rec.session_id,
                    "source_title": source_rec.title,
                    "up_to_seq": up_to_seq,
                    "copied_events": copied_events,
                    "handoff_turns": pkt.before_turns,
                }),
            );
        }
        Ok(detail)
    }

    /// Creates an ephemeral, read-only Side Question session (`scope_kind = "side_question"`)
    /// that borrows one-way PrivacyGate-sanitized context from an optional parent thread
    /// without interrupting the parent's active stream or polluting its history/sidebar.
    pub async fn create_side_question_session(
        &self,
        parent_session_id: Option<&str>,
        provider_id: Option<&str>,
        selection_text: Option<&str>,
        source_message_excerpt: Option<&str>,
        model: Option<&str>,
        project_id_override: Option<&str>,
        cwd_override: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        let gate = PrivacyGate::from_data_dir(&self.data_dir).with_source("侧边提问上下文");
        let parent_rec = if let Some(psid) = parent_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            let live_opt = self.live.lock().await.get(psid).cloned();
            if let Some(live) = live_opt {
                Some(live.state.lock().await.record.clone())
            } else {
                store::get_supervisor_session(&self.data_dir, psid)
                    .map_err(SupervisorError::internal)?
            }
        } else {
            None
        };

        let mut side_sections: Vec<String> = vec![
            "【侧边提问模式（Side Question · 只读支线）】\n\
你正在回答用户在主对话之外临时发起的侧边追问。\n\
请遵循以下原则：\n\
1. 直接、精炼、清晰地回答当前提问（优先解释概念、代码片段、报错细节或参数含义）。\n\
2. 本支线与主对话隔离：不要假设主对话已被修改，不要修改本地文件或执行写操作。".to_string(),
        ];

        if let Some(ref prec) = parent_rec {
            if let Ok(dval) = self.build_thread_bridge_digest(&prec.session_id, 1800) {
                let dtxt = dval
                    .get("digest")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if !dtxt.is_empty() {
                    side_sections.push(format!(
                        "【主对话只读背景（来源：{}）】\n{}",
                        gate.sanitize_text(&prec.title),
                        dtxt
                    ));
                }
            }
        }

        if let Some(excerpt) = source_message_excerpt
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let safe: String = gate.sanitize_text(excerpt).chars().take(1600).collect();
            side_sections.push(format!("【引用所在消息片段】\n{}", safe));
        }

        if let Some(sel) = selection_text.map(str::trim).filter(|s| !s.is_empty()) {
            let safe: String = gate.sanitize_text(sel).chars().take(2400).collect();
            side_sections.push(format!("【用户划词选中片段】\n> {}", safe.replace('\n', "\n> ")));
        }

        let eff_provider = provider_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| parent_rec.as_ref().map(|r| r.provider_id.clone()));
        let eff_project_id = project_id_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| parent_rec.as_ref().and_then(|r| r.project_id.clone()));
        let eff_cwd = cwd_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| parent_rec.as_ref().and_then(|r| r.cwd.clone()));
        let eff_worktree = parent_rec.as_ref().and_then(|r| r.worktree_path.clone());
        let sq_sid = format!("sq_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let sq_title = parent_rec
            .as_ref()
            .map(|r| format!("侧边提问 · {}", r.title.chars().take(40).collect::<String>()))
            .unwrap_or_else(|| "侧边提问".to_string());

        let created = self
            .create_thread_session(CreateThreadOpts {
                session_id: Some(sq_sid.clone()),
                provider_id: eff_provider,
                project_id: eff_project_id,
                cwd: eff_cwd,
                worktree_path: eff_worktree,
                title: Some(sq_title),
                scope_kind: Some("side_question".to_string()),
                supervision_mode: Some("triage".to_string()),
                permission_policy: Some("auto_wf_read".to_string()),
                auto_title: Some(false),
                inject_memory: Some(false),
                extra_preamble: Some(side_sections.join("\n\n")),
                ..Default::default()
            })
            .await?;

        if let Some(target_model) = model.map(str::trim).filter(|s| !s.is_empty()) {
            let _ = self.set_config_option(&sq_sid, "model", target_model).await;
            return self.get_session_detail(&sq_sid).await;
        }
        Ok(created)
    }

    pub async fn rewind_session(
        &self,
        session_id: &str,
        from_seq: i64,
    ) -> Result<Value, SupervisorError> {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        if let Some(live) = live_opt.as_ref() {
            let active = {
                let st = live.state.lock().await;
                st.active_turn
                    .as_ref()
                    .map(|h| !h.is_finished())
                    .unwrap_or(false)
            };
            if active {
                let _ = self.cancel_turn(session_id).await;
            }
            let mut st = live.state.lock().await;
            st.thought_buf.clear();
            st.thought_started_at = None;
            st.msg_buf.clear();
        }
        store::delete_supervisor_events_from(&self.data_dir, session_id, from_seq)
            .map_err(SupervisorError::internal)?;
        let detail = self.get_session_detail(session_id).await?;
        if let Some(live) = live_opt {
            let mut snap = detail.as_object().cloned().unwrap_or_default();
            snap.insert("type".to_string(), json!("snapshot"));
            let _ = live.stream_tx.send(Value::Object(snap));
        }
        Ok(detail)
    }

    pub async fn rename_session(
        &self,
        session_id: &str,
        title: &str,
    ) -> Result<Value, SupervisorError> {
        let clean: String = title.trim().chars().take(120).collect();
        if clean.is_empty() {
            return Err(SupervisorError::bad_request("Thread title cannot be empty"));
        }
        if let Some(live) = self.live.lock().await.get(session_id).cloned() {
            let mut st = live.state.lock().await;
            st.record.title = clean.clone();
            st.title_manually_set = true;
            store::save_supervisor_session(&self.data_dir, &mut st.record)
                .map_err(SupervisorError::internal)?;
            let _ = live
                .stream_tx
                .send(json!({ "type": "title", "title": clean }));
            self.publish_global_status(&st.record);
            return Ok(json!({
                "session": Self::serialize_session(&st.record, Some(&live), Some(&st)),
                "_engine": "rust-native",
            }));
        }
        let Some(mut rec) = store::get_supervisor_session(&self.data_dir, session_id)
            .map_err(SupervisorError::internal)?
        else {
            return Err(SupervisorError::not_found(format!(
                "Supervisor session not found: {}",
                session_id
            )));
        };
        rec.title = clean;
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;
        self.publish_global_status(&rec);
        Ok(json!({
            "session": Self::serialize_session(&rec, None, None),
            "_engine": "rust-native",
        }))
    }

    pub async fn close_session(&self, session_id: &str) -> Result<Value, SupervisorError> {
        let live_opt = self.live.lock().await.remove(session_id);
        let mut rec = if let Some(ref live) = live_opt {
            let mut st = live.state.lock().await;
            let had_perms = !st.pending_permissions.is_empty();
            for (_, mut perm) in st.pending_permissions.drain() {
                if let Some(tx) = perm.tx.take() {
                    let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                }
            }
            if had_perms {
                self.publish_inbox_updated("session_closed", &st.record.session_id);
            }
            if let Some(handle) = st.active_turn.take() {
                handle.abort();
            }
            self.flush_buffers(live, &mut st);
            st.record.clone()
        } else {
            store::get_supervisor_session(&self.data_dir, session_id)
                .map_err(SupervisorError::internal)?
                .ok_or_else(|| {
                    SupervisorError::not_found(format!(
                        "Supervisor session not found: {}",
                        session_id
                    ))
                })?
        };

        if let Some(ref live) = live_opt {
            if let Some(ref acp_sid) = rec.acp_session_id {
                live.conn.acp_to_sup.lock().await.remove(acp_sid);
                live.conn.client.close_session(acp_sid).await;
            }
            if !live.conn.multiplex {
                live.conn.client.close().await;
            }
        }
        self.settle_session_acp_bg_tasks(session_id, live_opt.as_ref(), "stopped");
        rec.status = "CLOSED".to_string();
        rec.closed_at = Some(now_iso_utc());
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;
        if let Some(live) = live_opt {
            let _ = live
                .stream_tx
                .send(json!({ "type": "status", "status": "CLOSED" }));
            let _ = live.stream_tx.send(json!({ "type": "closed" }));
        }
        self.publish_global_status(&rec);
        Ok(Self::serialize_session(&rec, None, None))
    }

    pub async fn delete_session(&self, session_id: &str) -> Result<Value, SupervisorError> {
        if self.live.lock().await.contains_key(session_id) {
            let _ = self.close_session(session_id).await;
        }
        {
            let mut pc = self.parent_children.lock().await;
            pc.remove(session_id);
            for children in pc.values_mut() {
                children.remove(session_id);
            }
        }
        let deleted = store::delete_supervisor_session_checked(&self.data_dir, session_id)
            .map_err(SupervisorError::internal)?;
        if !deleted {
            return Err(SupervisorError::not_found(format!(
                "Supervisor session not found: {}",
                session_id
            )));
        }
        let _ = self.global_events_tx.send(json!({
            "type": "supervisor_session_deleted",
            "session_id": session_id,
            "source": "rust-native",
        }));
        Ok(json!({ "ok": true, "session_id": session_id, "_engine": "rust-native" }))
    }

    pub async fn subscribe_session(
        &self,
        session_id: &str,
    ) -> Option<broadcast::Receiver<Value>> {
        let live = self.live.lock().await.get(session_id).cloned()?;
        Some(live.stream_tx.subscribe())
    }

    pub(super) fn extract_fenced_json_tag(markdown_text: &str, tag: &str) -> Option<Value> {
        let pat = format!(r"(?s)```(?i:{})\s*\r?\n(.*?)\s*```", regex::escape(tag));
        let re = Regex::new(&pat).ok()?;
        let cap = re.captures(markdown_text)?;
        serde_json::from_str::<Value>(cap[1].trim()).ok()
    }

    pub async fn run_one_shot_acp_prompt(
        &self,
        provider_id: Option<&str>,
        prompt: &str,
        cwd: &Path,
        timeout_sec: u64,
    ) -> Result<String, SupervisorError> {
        let pid = self
            .resolve_default_provider_id(provider_id)
            .unwrap_or_else(|_| "mock-acp".to_string());
        let providers = load_providers(&self.data_dir);
        let p_opt = providers.into_iter().find(|p| p.provider_id == pid);
        let use_mock = pid == "mock-acp"
            || p_opt
                .as_ref()
                .map(|p| {
                    !p.enabled
                        || p.command
                            .to_ascii_lowercase()
                            .contains("python")
                            && p.args.iter().any(|a| a.contains("acp_mock"))
                })
                .unwrap_or(true);

        let reply_acc = Arc::new(Mutex::new(String::new()));
        let reply_ref = Arc::clone(&reply_acc);
        let on_notif: NotificationHandler = Arc::new(move |method: String, params: Value| {
            let reply_inner = Arc::clone(&reply_ref);
            Box::pin(async move {
                if method == "session/update" {
                    let upd = params.get("update").unwrap_or(&params);
                    if upd.get("sessionUpdate").and_then(|v| v.as_str()) == Some("agent_message_chunk") {
                        if let Some(txt) = upd
                            .get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(|v| v.as_str())
                        {
                            reply_inner.lock().await.push_str(txt);
                        }
                    }
                }
            })
        });
        let on_req: RequestHandler = Arc::new(|method: String, _params: Value| {
            Box::pin(async move {
                if method == "session/request_permission" {
                    Ok(json!({ "outcome": { "outcome": "selected", "optionId": "reject_once" } }))
                } else {
                    Err(format!("denied in one-shot node runner: {}", method))
                }
            })
        });
        let on_exit: ExitHandler = Arc::new(|_rc: Option<i32>, _tail: String| {
            Box::pin(async move {})
        });

        let mut init_timeout_sec = 15u64;
        let client = if use_mock {
            Ok(AcpClient::start_in_process_mock(
                Some(on_notif),
                Some(on_req),
                Some(on_exit),
            ))
        } else {
            let prov = p_opt.ok_or_else(|| {
                SupervisorError::not_found(format!("provider not found: {}", pid))
            })?;
            init_timeout_sec = prov.startup_timeout_sec.clamp(10, 60);
            AcpClient::start_for_provider(
                &prov,
                &self.data_dir,
                cwd,
                "dev",
                Some(on_notif),
                Some(on_req),
                Some(on_exit),
            )
        }
        .map_err(|e| SupervisorError::from_acp("one-shot ACP/CLI start failed", e))?;

        let init_res = client.initialize(Duration::from_secs(init_timeout_sec)).await;
        if let Err(e) = init_res {
            client.force_kill_blocking();
            return Err(SupervisorError::from_acp("one-shot initialize failed", e));
        }
        let cwd_s = norm_slash(cwd);
        let sess_res = client
            .request(
                "session/new",
                json!({ "cwd": cwd_s, "mcpServers": [] }),
                Some(Duration::from_secs(20)),
            )
            .await;
        let acp_sid = match sess_res {
            Ok(v) => v
                .get("sessionId")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            Err(e) => {
                client.force_kill_blocking();
                return Err(SupervisorError::from_acp("one-shot session/new failed", e));
            }
        };
        let prompt_res = client
            .request(
                "session/prompt",
                json!({
                    "sessionId": acp_sid,
                    "prompt": [{ "type": "text", "text": prompt }]
                }),
                Some(Duration::from_secs(timeout_sec.clamp(10, 300))),
            )
            .await;
        let _ = client
            .request(
                "session/close",
                json!({ "sessionId": acp_sid }),
                Some(Duration::from_secs(5)),
            )
            .await;
        client.force_kill_blocking();

        if let Err(e) = prompt_res {
            return Err(SupervisorError::from_acp("one-shot session/prompt failed", e));
        }
        // Give any final chunk task a tiny moment to flush
        tokio::time::sleep(Duration::from_millis(20)).await;
        let text = reply_acc.lock().await.clone();
        Ok(text)
    }

    pub async fn list_sessions_for_run(&self, run_id: &str) -> Result<Vec<Value>, SupervisorError> {
        let rows = store::list_supervisor_sessions_for_run(&self.data_dir, run_id, 50)
            .map_err(SupervisorError::internal)?;
        let live_guard = self.live.lock().await;
        let mut out = Vec::new();
        for r in rows {
            let is_live = live_guard.contains_key(&r.session_id);
            let mut val = Self::serialize_session(&r, None, None);
            if let Some(m) = val.as_object_mut() {
                m.insert("is_live".to_string(), json!(is_live));
                m.insert("live".to_string(), json!(is_live));
            }
            out.push(val);
        }
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_run_session(
        &self,
        run_id: &str,
        provider_id: Option<&str>,
        step_id: Option<&str>,
        supervision_mode: &str,
        permission_policy: &str,
        initial_prompt: Option<&str>,
        ai_view: Option<&Value>,
        title: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        let extra = ai_view.map(|v| {
            let safe = PrivacyGate::from_data_dir(&self.data_dir).sanitize_json(v);
            format!(
                "当前关联工作流运行上下文（已脱敏）：run_id={}\n{}",
                run_id,
                serde_json::to_string_pretty(&safe).unwrap_or_default()
            )
        });
        let created = self
            .create_thread_session(CreateThreadOpts {
                session_id: None,
                provider_id: provider_id.map(String::from),
                title: Some(
                    title
                        .filter(|s| !s.trim().is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| format!("Run Supervisor · {}", run_id)),
                ),
                project_id: None,
                cwd: Some(norm_slash(&self.data_dir)),
                worktree_path: None,
                permission_policy: Some(permission_policy.to_string()),
                supervision_mode: Some(supervision_mode.to_string()),
                scope_kind: Some("run_supervisor".to_string()),
                initial_prompt: initial_prompt.map(String::from),
                inject_memory: Some(true),
                extra_preamble: extra,
                disabled_mcp_servers: None,
                attachments: Vec::new(),
                auto_title: Some(false),
                tool_packs: Vec::new(),
                allowed_tools: Vec::new(),
                config_overrides: HashMap::new(),
            })
            .await?;

        let sid = created["session"]["session_id"]
            .as_str()
            .unwrap_or("")
            .to_string();
        if !sid.is_empty() {
            if let Ok(Some(mut row)) = store::get_supervisor_session(&self.data_dir, &sid) {
                row.run_id = Some(run_id.to_string());
                row.step_id = step_id.map(String::from);
                row.scope_kind = "run_supervisor".to_string();
                store::save_supervisor_session(&self.data_dir, &mut row)
                    .map_err(SupervisorError::internal)?;
            }
            if let Some(live) = self.live.lock().await.get(&sid).cloned() {
                let mut st = live.state.lock().await;
                st.record.run_id = Some(run_id.to_string());
                st.record.step_id = step_id.map(String::from);
                st.record.scope_kind = "run_supervisor".to_string();
            }
            return self.get_session_detail(&sid).await;
        }
        Ok(created)
    }

    pub async fn record_param_patch_applied(
        &self,
        session_id: &str,
        patch: &Value,
        diagnosis: &str,
        new_status: &str,
    ) -> Result<Value, SupervisorError> {
        let row = store::get_supervisor_session(&self.data_dir, session_id)
            .map_err(SupervisorError::internal)?
            .ok_or_else(|| SupervisorError::not_found(format!("session not found: {}", session_id)))?;
        let payload = json!({
            "patch": patch,
            "diagnosis": diagnosis,
            "run_status": new_status,
        });
        let ev = store::append_supervisor_event(
            &self.data_dir,
            session_id,
            row.run_id.as_deref(),
            row.step_id.as_deref(),
            "param_patch_applied",
            &payload,
        )
        .map_err(SupervisorError::internal)?;
        if let Some(live) = self.live.lock().await.get(session_id).cloned() {
            let _ = live.stream_tx.send(json!({
                "type": "event",
                "event": ev,
            }));
        }
        Ok(serde_json::to_value(ev).unwrap_or_else(|_| json!({ "ok": true })))
    }

    pub async fn run_graph_node_task(
        &self,
        run_id: &str,
        workflow_id: &str,
        step_id: &str,
        prompt: &str,
        provider_id: Option<&str>,
        output_dir: &Path,
    ) -> Result<(Value, String), SupervisorError> {
        self.run_graph_node_task_with_options(
            run_id,
            workflow_id,
            step_id,
            prompt,
            provider_id,
            output_dir,
            &[],
            false,
            true,
        )
        .await
    }

    /// Pooled, Tool-Pack-aware Workflow AI node execution:
    /// reuses `SupervisorManager`'s multiplexed ACP pool and attaches narrowed `orlo-runtime`
    /// MCP tools instead of cold-starting & killing an isolated toolless process per node.
    #[allow(clippy::too_many_arguments)]
    pub async fn run_graph_node_task_with_options(
        &self,
        run_id: &str,
        workflow_id: &str,
        step_id: &str,
        prompt: &str,
        provider_id: Option<&str>,
        output_dir: &Path,
        tool_packs: &[String],
        writable_workspace: bool,
        reuse_pool: bool,
    ) -> Result<(Value, String), SupervisorError> {
        self.run_graph_node_task_v2(
            run_id,
            workflow_id,
            step_id,
            prompt,
            output_dir,
            GraphNodeTaskOpts {
                provider_id,
                node_title: None,
                tool_packs,
                writable_workspace,
                reuse_pool,
                timeout_sec: 180,
                inject_memory: false,
                project_id: None,
                supervision_mode_override: None,
                permission_policy_override: None,
                config_overrides: HashMap::new(),
            },
        )
        .await
    }

    pub async fn run_graph_node_task_v2(
        &self,
        run_id: &str,
        workflow_id: &str,
        step_id: &str,
        prompt: &str,
        output_dir: &Path,
        opts: GraphNodeTaskOpts<'_>,
    ) -> Result<(Value, String), SupervisorError> {
        let _ = fs::create_dir_all(output_dir);
        let timeout_sec = opts.timeout_sec.clamp(30, 1800);
        if !opts.reuse_pool {
            let reply = self
                .run_one_shot_acp_prompt(opts.provider_id, prompt, output_dir, timeout_sec)
                .await?;
            let outputs = Self::extract_fenced_json_tag(&reply, "wf_node_outputs")
                .unwrap_or_else(|| json!({ "summary": reply.chars().take(200).collect::<String>() }));
            return Ok((outputs, reply));
        }

        let eff_pid = self
            .resolve_default_provider(opts.provider_id)
            .unwrap_or_else(|_| "mock-acp".to_string());
        let sup_mode = if !opts.writable_workspace {
            "triage"
        } else {
            opts.supervision_mode_override.unwrap_or("dev")
        };
        let perm_policy = if opts.writable_workspace {
            match opts.permission_policy_override {
                Some(p @ ("ask_all" | "auto_wf_read" | "auto_safe_all" | "auto_workspace_edit" | "auto_all")) => p,
                _ => "auto_workspace_edit",
            }
        } else {
            "auto_safe_all"
        };
        let display_title = opts
            .node_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("[Node:{}/{}] {}", workflow_id, run_id, step_id));
        let created = self
            .create_thread_session(CreateThreadOpts {
                session_id: None,
                provider_id: Some(eff_pid.clone()),
                title: Some(display_title),
                project_id: opts.project_id.map(String::from),
                cwd: Some(norm_slash(output_dir)),
                worktree_path: None,
                permission_policy: Some(perm_policy.to_string()),
                supervision_mode: Some(sup_mode.to_string()),
                scope_kind: Some("bot".to_string()),
                initial_prompt: None,
                inject_memory: Some(opts.inject_memory),
                extra_preamble: None,
                disabled_mcp_servers: None,
                attachments: Vec::new(),
                auto_title: Some(false),
                tool_packs: opts.tool_packs.to_vec(),
                allowed_tools: Vec::new(),
                config_overrides: opts.config_overrides,
            })
            .await;

        let sid = match created {
            Ok(val) => val["session"]["session_id"]
                .as_str()
                .unwrap_or("")
                .to_string(),
            Err(_) => {
                // Graceful fallback to one-shot runner if provider lacks pooled session support
                let reply = self
                    .run_one_shot_acp_prompt(opts.provider_id, prompt, output_dir, timeout_sec)
                    .await?;
                let outputs = Self::extract_fenced_json_tag(&reply, "wf_node_outputs")
                    .unwrap_or_else(|| json!({ "summary": reply.chars().take(200).collect::<String>() }));
                return Ok((outputs, reply));
            }
        };

        // Persist `(run_id, step_id)` directly on `supervisor_sessions` so `list_sessions_for_run`
        // and `StudioSubSessionStage` always resolve the exact node subagent session.
        if !sid.is_empty() {
            if let Ok(Some(mut row)) = store::get_supervisor_session(&self.data_dir, &sid) {
                row.run_id = Some(run_id.to_string());
                row.step_id = Some(step_id.to_string());
                let _ = store::save_supervisor_session(&self.data_dir, &mut row);
            }
            if let Some(live) = self.live.lock().await.get(&sid).cloned() {
                let mut st = live.state.lock().await;
                st.record.run_id = Some(run_id.to_string());
                st.record.step_id = Some(step_id.to_string());
            }
        }

        // Immediately broadcast `(run_id, step_id) -> session_id` so Workflow Studio binds
        // live SubSessionView & canvas node telemetry at t = 0ms instead of acting as a black box.
        let _ = self.global_events_tx.send(json!({
            "type": "node_acp_session",
            "run_id": run_id,
            "step_id": step_id,
            "session_id": sid,
            "provider_id": eff_pid,
            "source": "rust-native",
        }));

        let send_res = self.send_prompt(&sid, prompt, Some(step_id), false).await;
        if let Err(e) = send_res {
            let _ = self.close_session(&sid).await;
            return Err(e);
        }
        let wait_res = self.wait_for_turn(&sid, Duration::from_secs(timeout_sec)).await;
        let events = store::list_supervisor_events(&self.data_dir, &sid, 0, 5000).unwrap_or_default();
        let _ = self.close_session(&sid).await;
        wait_res?;

        let reply = events
            .into_iter()
            .filter(|e| e.kind == "assistant_message")
            .filter_map(|e| e.payload.get("text").and_then(|v| v.as_str()).map(String::from))
            .collect::<Vec<_>>()
            .join("\n\n");
        let mut outputs = Self::extract_fenced_json_tag(&reply, "wf_node_outputs")
            .unwrap_or_else(|| json!({ "summary": reply.chars().take(200).collect::<String>() }));
        if let Some(m) = outputs.as_object_mut() {
            m.entry("__node_session_id".to_string())
                .or_insert_with(|| json!(sid));
        }
        Ok((outputs, reply))
    }

    pub async fn run_agent_router_task(
        &self,
        _run_id: &str,
        _workflow_id: &str,
        _step_id: &str,
        prompt: &str,
        provider_id: Option<&str>,
        run_dir: &Path,
    ) -> Result<Value, SupervisorError> {
        let reply = self
            .run_one_shot_acp_prompt(provider_id, prompt, run_dir, 60)
            .await?;
        Self::extract_fenced_json_tag(&reply, "wf_route_decision")
            .ok_or_else(|| SupervisorError::internal("router did not emit wf_route_decision JSON"))
    }

    pub async fn run_self_heal_task(
        &self,
        run_id: &str,
        step_id: &str,
        error_msg: &str,
        ai_view: &Value,
        provider_id: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        let safe_view = PrivacyGate::from_data_dir(&self.data_dir).sanitize_json(ai_view);
        let prompt = format!(
            "确定性步骤 `{}` 在运行 `{}` 中失败：{}\n\n脱敏上下文：{}\n请返回 ```wf_heal_action JSON 代码块（action=patch_inputs|escalate, param_patch, diagnosis）。",
            step_id,
            run_id,
            error_msg,
            serde_json::to_string(&safe_view).unwrap_or_default()
        );
        let reply = self
            .run_one_shot_acp_prompt(provider_id, &prompt, &self.data_dir, 60)
            .await?;
        Self::extract_fenced_json_tag(&reply, "wf_heal_action")
            .ok_or_else(|| SupervisorError::internal("self_heal did not emit wf_heal_action JSON"))
    }

    pub async fn run_gate_prereview(
        &self,
        run_id: &str,
        workflow_id: &str,
        step_id: &str,
        ai_view: &Value,
        provider_id: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        let safe_view = PrivacyGate::from_data_dir(&self.data_dir).sanitize_json(ai_view);
        let prompt = format!(
            "请为工作流 `{}` (run_id={}, gate={}) 生成只读人工门预审简报（不可代替人工审批）。\n\n脱敏视图：{}\n请返回 ```wf_gate_brief JSON 代码块。",
            workflow_id,
            run_id,
            step_id,
            serde_json::to_string(&safe_view).unwrap_or_default()
        );
        let reply = self
            .run_one_shot_acp_prompt(provider_id, &prompt, &self.data_dir, 60)
            .await?;
        Ok(Self::extract_fenced_json_tag(&reply, "wf_gate_brief").unwrap_or_else(|| {
            json!({
                "summary": reply.chars().take(400).collect::<String>(),
                "risk_assessment": "medium",
                "recommended_decision": "review",
            })
        }))
    }

    pub fn set_run_auto_track(&self, run_id: &str, enabled: bool) -> Value {
        let mut g = self.auto_track_runs.lock().unwrap_or_else(|e| e.into_inner());
        if enabled {
            if g.len() >= 64 {
                g.clear();
            }
            g.insert(run_id.to_string());
        } else {
            g.remove(run_id);
        }
        json!({ "ok": true, "run_id": run_id, "auto_track": enabled })
    }

    pub fn is_run_auto_track(&self, run_id: &str) -> bool {
        self.auto_track_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(run_id)
    }

    pub fn parent_session_id_from_trigger(trigger_source: &str) -> Option<&str> {
        trigger_source
            .trim()
            .strip_prefix("thread:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    pub async fn get_parent_session_summary(&self, trigger_source: &str) -> Option<Value> {
        let sid = Self::parent_session_id_from_trigger(trigger_source)?;
        let rec = store::get_supervisor_session(&self.data_dir, sid).ok()??;
        let is_live = self.live.lock().await.contains_key(&rec.session_id);
        let mut val = Self::serialize_session(&rec, None, None);
        if let Some(m) = val.as_object_mut() {
            m.insert("is_live".to_string(), json!(is_live));
            m.insert("live".to_string(), json!(is_live));
            m.insert("takeover_mode".to_string(), json!("main_thread"));
        }
        Some(val)
    }

    pub async fn ensure_run_tracker_session(
        &self,
        run_id: &str,
        workflow_id: &str,
        provider_id: Option<&str>,
        permission_policy: &str,
        ai_view: Option<&Value>,
    ) -> Result<Value, SupervisorError> {
        self.ensure_run_tracker_session_with_options(
            run_id,
            workflow_id,
            provider_id,
            permission_policy,
            ai_view,
            false,
        )
        .await
    }

    pub async fn ensure_run_tracker_session_with_options(
        &self,
        run_id: &str,
        workflow_id: &str,
        provider_id: Option<&str>,
        permission_policy: &str,
        ai_view: Option<&Value>,
        force_dedicated: bool,
    ) -> Result<Value, SupervisorError> {
        let run_opt = store::get_run(&self.data_dir, run_id).ok().flatten();
        let parent_sid = run_opt
            .as_ref()
            .and_then(|r| Self::parent_session_id_from_trigger(&r.trigger_source))
            .map(String::from);

        let existing = store::list_supervisor_sessions_for_run(&self.data_dir, run_id, 50)
            .map_err(SupervisorError::internal)?
            .into_iter()
            .find(|r| r.step_id.as_deref() == Some(RUN_TRACKER_STEP_ID));
        if let Some(rec) = existing {
            let is_live = self.live.lock().await.contains_key(&rec.session_id);
            let mut s_val = Self::serialize_session(&rec, None, None);
            if let Some(m) = s_val.as_object_mut() {
                m.insert("is_live".to_string(), json!(is_live));
                m.insert("live".to_string(), json!(is_live));
            }
            let events = store::list_latest_supervisor_events(&self.data_dir, &rec.session_id, 120)
                .map(|(ev, _, _)| ev)
                .unwrap_or_default();
            return Ok(json!({
                "session": s_val,
                "events": events,
                "reused": true,
                "takeover_mode": "dedicated",
                "parent_session_id": parent_sid,
                "auto_track": self.is_run_auto_track(run_id),
            }));
        }

        // If invoked from a main conversation thread (`trigger_source == "thread:<sid>"`) and no
        // dedicated monitor AI has been explicitly dispatched, let the main thread take over directly.
        if !force_dedicated {
            if let Some(psid) = parent_sid.as_deref() {
                if let Ok(Some(parent_rec)) = store::get_supervisor_session(&self.data_dir, psid) {
                    let is_live = self.live.lock().await.contains_key(&parent_rec.session_id);
                    let mut s_val = Self::serialize_session(&parent_rec, None, None);
                    if let Some(m) = s_val.as_object_mut() {
                        m.insert("is_live".to_string(), json!(is_live));
                        m.insert("live".to_string(), json!(is_live));
                        m.insert("shared_run_thread".to_string(), json!(true));
                    }
                    let events = store::list_latest_supervisor_events(&self.data_dir, &parent_rec.session_id, 120)
                        .map(|(ev, _, _)| ev)
                        .unwrap_or_default();
                    return Ok(json!({
                        "session": s_val,
                        "events": events,
                        "reused": true,
                        "takeover_mode": "main_thread",
                        "parent_session_id": psid,
                        "auto_track": self.is_run_auto_track(run_id),
                    }));
                }
            }
        }

        let inherited_pid = if provider_id.is_none() {
            parent_sid
                .as_deref()
                .and_then(|psid| store::get_supervisor_session(&self.data_dir, psid).ok().flatten())
                .map(|p| p.provider_id)
        } else {
            None
        };
        let eff_pid = provider_id.or(inherited_pid.as_deref());
        let sys_prompt = if let Some(psid) = parent_sid.as_deref() {
            format!(
                "你是由主会话 `{}` 派发给运行 `{}`（工作流 `{}`）的独立只读监控 AI（wf_tracker_action）。保持只读分析，不污染主会话上下文，不可绕过 L2 人工门。",
                psid, run_id, workflow_id
            )
        } else {
            format!(
                "你现在是运行 `{}`（工作流 `{}`）的全流程 AI 监工（wf_tracker_action）。保持只读分析，不可绕过 L2 人工门。",
                run_id, workflow_id
            )
        };
        let created = self
            .create_run_session(
                run_id,
                eff_pid,
                Some(RUN_TRACKER_STEP_ID),
                "triage",
                permission_policy,
                Some(&sys_prompt),
                ai_view,
                Some(&format!("Run Tracker · {}", run_id)),
            )
            .await?;
        let mut out = created;
        if let Some(m) = out.as_object_mut() {
            m.insert("reused".to_string(), json!(false));
            m.insert("takeover_mode".to_string(), json!("dedicated"));
            m.insert("parent_session_id".to_string(), json!(parent_sid));
            m.insert("auto_track".to_string(), json!(self.is_run_auto_track(run_id)));
        }
        Ok(out)
    }

    pub async fn notify_run_milestone(
        &self,
        run_id: &str,
        workflow_id: &str,
        status: &str,
        step_id: Option<&str>,
        ai_view: Value,
    ) {
        let safe_view = PrivacyGate::from_data_dir(&self.data_dir).sanitize_json(&ai_view);

        // Zero-token silent milestone sync back to the calling main thread (when not delegated to a dedicated tracker)
        if let Ok(Some(run)) = store::get_run(&self.data_dir, run_id) {
            if let Some(psid) = Self::parent_session_id_from_trigger(&run.trigger_source) {
                let has_dedicated = store::list_supervisor_sessions_for_run(&self.data_dir, run_id, 50)
                    .map(|rows| rows.iter().any(|r| r.step_id.as_deref() == Some(RUN_TRACKER_STEP_ID)))
                    .unwrap_or(false);
                if !has_dedicated {
                    let payload = json!({
                        "run_id": run_id,
                        "workflow_id": workflow_id,
                        "status": status,
                        "step_id": step_id,
                        "summary": safe_view.get("summary").and_then(|v| v.as_str()).unwrap_or(""),
                    });
                    if let Ok(ev) = store::append_supervisor_event(
                        &self.data_dir,
                        psid,
                        Some(run_id),
                        step_id,
                        "workflow_milestone",
                        &payload,
                    ) {
                        let live_opt = self.live.lock().await.get(psid).cloned();
                        if let Some(live) = live_opt {
                            let _ = live.stream_tx.send(json!({
                                "type": "event",
                                "event": ev,
                            }));
                        }
                    }
                }
            }
        }

        if !self.is_run_auto_track(run_id) {
            return;
        }
        let msg = format!(
            "[MILESTONE:{}] workflow={} run_id={} status={} current_step_id={}\n{}",
            status,
            workflow_id,
            run_id,
            status,
            step_id.unwrap_or(""),
            serde_json::to_string(&safe_view).unwrap_or_default()
        );
        if let Ok(ensured) = self
            .ensure_run_tracker_session(run_id, workflow_id, None, "auto_wf_read", Some(&safe_view))
            .await
        {
            if let Some(sid) = ensured
                .get("session")
                .and_then(|s| s.get("session_id"))
                .and_then(|v| v.as_str())
            {
                let _ = self.send_prompt(sid, &msg, None, false).await;
            }
        }
    }

    pub async fn run_post_mortem(
        &self,
        run_id: &str,
        workflow_id: &str,
        ai_view: Value,
        provider_id: Option<&str>,
    ) -> Result<Value, SupervisorError> {
        let safe_view = PrivacyGate::from_data_dir(&self.data_dir).sanitize_json(&ai_view);
        let ensured = self
            .ensure_run_tracker_session(run_id, workflow_id, provider_id, "auto_wf_read", Some(&safe_view))
            .await?;
        let sid = ensured
            .get("session")
            .and_then(|s| s.get("session_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let prompt = format!(
            "请基于以下脱敏运行快照生成全流程复盘（post_mortem），列出关键观察与可固化的优化建议（wf_tracker_action）。\n{}",
            serde_json::to_string(&safe_view).unwrap_or_default()
        );
        let reply = self
            .run_one_shot_acp_prompt(provider_id, &prompt, &self.data_dir, 60)
            .await?;
        let _ = store::append_supervisor_event(
            &self.data_dir,
            &sid,
            Some(run_id),
            Some(RUN_TRACKER_STEP_ID),
            "post_mortem",
            &json!({ "text": reply }),
        );
        Ok(json!({
            "ok": true,
            "run_id": run_id,
            "session_id": sid,
            "review": reply,
        }))
    }
}
