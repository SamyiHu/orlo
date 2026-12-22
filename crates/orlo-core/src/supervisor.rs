//! Pure-Rust ACP Supervisor Control Plane (Batch 5b).
//!
//! Enforces:
//! - Privacy Gate boundaries (`runs/`, `runtime.db`, `local.overrides.json` always warned/blocked).
//! - `auto_safe_all` strictly limited to non-sensitive reads (`wf_*` read tools & `read`/`search`/`fetch`).
//! - Inbound `fs/read_text_file` & `fs/write_text_file` sandboxed to session `cwd` (writes require human approval).
//! - Per-`(provider_id, supervision_mode)` multiplexed ACP connection pool + `dsh-acp` YAML patch overlay.
//! - Full persistence in existing SQLite tables `supervisor_sessions` & `supervisor_events`.

use crate::acp::{
    load_providers, AcpClient, AcpError, ExitHandler, NotificationHandler, RequestHandler,
    ResolvedAcpProvider,
};
use crate::paths::norm_slash;
use crate::privacy::PrivacyGate;
use crate::store::{
    self, now_iso_utc, SupervisorEventRow, SupervisorSessionRow,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::{broadcast, oneshot, Mutex};

pub const SAFE_WF_READ_TOOLS: &[&str] = &[
    "orlo_list",
    "orlo_inspect",
    "orlo_query_knowledge",
    "orlo_list_proposals",
    "orlo_locks",
    "orlo_memory_search",
    "orlo_memory_list",
    "orlo_acp_catalog",
    "orlo_batch_search",
    "orlo_batch_read",
];
pub const ALL_WF_TOOLS: &[&str] = &[
    "orlo_list",
    "orlo_inspect",
    "orlo_query_knowledge",
    "orlo_list_proposals",
    "orlo_locks",
    "orlo_memory_search",
    "orlo_memory_save",
    "orlo_memory_invalidate",
    "orlo_memory_list",
    "orlo_acp_catalog",
    "orlo_acp_delegate",
    "orlo_acp_fanout",
    "orlo_start",
    "orlo_resume_retry",
    "orlo_propose_evolution",
    "orlo_batch_search",
    "orlo_batch_read",
    "orlo_batch_edit",
    "orlo_run_checks",
];
pub const SAFE_ACP_READ_KINDS: &[&str] = &["read", "search", "fetch"];
pub const SAFE_ACP_EDIT_KINDS: &[&str] = &["edit", "write"];
pub const VALID_PERMISSION_POLICIES: &[&str] = &[
    "ask_all",
    "auto_wf_read",
    "auto_safe_all",
    "auto_workspace_edit",
    "auto_all",
];
const RUN_TRACKER_STEP_ID: &str = "__run_tracker__";
const PERMISSION_STORM_REJECTION_LIMIT: u32 = 3;
const PERMISSION_MAX_PENDING_QUEUE: usize = 12;
const HANDOFF_MAX_CHARS: usize = 12_000;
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
    pub created_at: String,
}

struct PendingPermissionEntry {
    public: PendingPermissionPublic,
    tx: Option<oneshot::Sender<Value>>,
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

fn is_sensitive_text(text: &str) -> bool {
    let re = Regex::new(r#"(?i)(?:^|[\\/'"\s])(?:runs[\\/]|runtime\.db\b|local\.overrides\.json\b)"#)
        .expect("valid sensitive regex");
    re.is_match(text)
}

pub fn normalize_wf_tool_name(title: &str) -> Option<&'static str> {
    let t = title.trim();
    if t.is_empty() {
        return None;
    }
    for &name in ALL_WF_TOOLS {
        if t == name
            || t.ends_with(&format!("__{}", name))
            || t.ends_with(&format!("/{}", name))
            || t.ends_with(&format!(":{}", name))
        {
            return Some(name);
        }
    }
    None
}

/// Infers effective tool kind when an ACP harness omits `kind` or passes generic `"other"`.
/// Strictly read-only file/search/git inspection tools map to `"read"`; workspace file-edit
/// tools map to `"edit"`; everything else stays `"other"` or `"execute"` so dangerous shell
/// operations are never auto-approved.
pub fn infer_effective_tool_kind(raw_kind: &str, tool_title: &str) -> String {
    let k = raw_kind.trim().to_ascii_lowercase();
    if !k.is_empty() && k != "other" && k != "unknown" && k != "tool" {
        return k;
    }
    let low = tool_title.trim().to_ascii_lowercase();
    let first_tok = low
        .split(|c: char| c.is_whitespace() || c == '(' || c == ':')
        .next()
        .unwrap_or("");
    let tail_tok = first_tok
        .rsplit(|c: char| c == '/' || c == ':' || c == '.')
        .next()
        .unwrap_or(first_tok);
    let tail_tok = tail_tok
        .rsplit("__")
        .next()
        .unwrap_or(tail_tok);

    const READ_TOKENS: &[&str] = &[
        "read", "read_file", "view_file", "view_file_outline", "view_code_item",
        "list_dir", "ls", "find_by_name", "glob", "grep", "grep_search",
        "search", "batch_search", "quick_outline", "read_slices", "fetch",
        "git_status", "git_diff", "git_log", "stat",
        "orlo_batch_search", "orlo_batch_read",
    ];
    if READ_TOKENS.contains(&tail_tok)
        || low.starts_with("read_file ")
        || low.starts_with("view_file ")
        || low.starts_with("grep ")
        || low.starts_with("git status")
        || low.starts_with("git diff")
        || low.starts_with("git log")
    {
        return "read".to_string();
    }
    const EDIT_TOKENS: &[&str] = &[
        "edit", "edit_file", "write", "write_file", "write_to_file",
        "replace_file_content", "multi_replace_file_content", "apply_patch",
        "apply_edits", "create_file", "orlo_batch_edit",
    ];
    if EDIT_TOKENS.contains(&tail_tok) || low.starts_with("edit ") || low.starts_with("write_file ") {
        return "edit".to_string();
    }
    if tail_tok == "orlo_run_checks" {
        return "execute".to_string();
    }
    if k.is_empty() {
        "other".to_string()
    } else {
        k
    }
}

/// Stable session-level signature for `allow_always` / `reject_always` caching and storm detection.
pub fn permission_approval_key(effective_kind: &str, tool_title: &str) -> String {
    let low = tool_title.trim().to_ascii_lowercase();
    let head = low
        .split(|c: char| c.is_whitespace() || c == '(' || c == ':')
        .next()
        .unwrap_or("tool");
    format!("{}:{}", effective_kind.trim().to_ascii_lowercase(), head)
}

fn extract_candidate_paths(raw_input: &Value) -> Vec<String> {
    let mut paths = Vec::new();
    if let Some(obj) = raw_input.as_object() {
        for key in ["path", "file_path", "target_file", "file", "AbsolutePath", "Path", "cwd"] {
            if let Some(s) = obj.get(key).and_then(|v| v.as_str()).map(str::trim) {
                if !s.is_empty() {
                    paths.push(s.to_string());
                }
            }
        }
        // Also inspect batched workspace arrays (`files`, `paths`, `edits`, `queries`, `commands`)
        if let Some(arr) = obj.get("paths").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    paths.push(s.to_string());
                }
            }
        }
        for list_key in ["files", "edits", "queries", "commands"] {
            if let Some(arr) = obj.get(list_key).and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        paths.push(s.to_string());
                    } else if let Some(sub) = item.as_object() {
                        for k in ["path", "cwd"] {
                            if let Some(s) = sub.get(k).and_then(|v| v.as_str()).map(str::trim) {
                                if !s.is_empty() {
                                    paths.push(s.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    paths
}

fn path_escapes_workspace(cwd: &str, candidate: &str) -> bool {
    let c = candidate.trim();
    if c.is_empty() || cwd.trim().is_empty() {
        return false;
    }
    if c.contains("..\\") || c.contains("../") || c == ".." {
        return true;
    }
    let req_p = PathBuf::from(c);
    if !req_p.is_absolute() {
        return false;
    }
    let base_raw = PathBuf::from(cwd);
    let base = fs::canonicalize(&base_raw).unwrap_or(base_raw);
    let target = if req_p.exists() {
        fs::canonicalize(&req_p).unwrap_or(req_p)
    } else if let Some(parent) = req_p.parent() {
        let cp = fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        match req_p.file_name() {
            Some(f) => cp.join(f),
            None => cp,
        }
    } else {
        req_p
    };
    !target.starts_with(&base)
}

/// Returns `(is_safe_wf_read, privacy_warning)`.
pub fn assess_permission_privacy(tool_title: &str, raw_input: &Value) -> (bool, Option<String>) {
    assess_permission_privacy_with_cwd(tool_title, raw_input, "")
}

pub fn assess_permission_privacy_with_cwd(
    tool_title: &str,
    raw_input: &Value,
    cwd: &str,
) -> (bool, Option<String>) {
    assess_permission_privacy_for_policy(tool_title, raw_input, cwd, "auto_safe_all")
}

/// Evaluates whether a tool call is a safe workflow read or triggers a hard Privacy Gate /
/// workspace-escape warning. Under `auto_all` ("完全放行"), non-sensitive out-of-cwd paths are
/// permitted while hard Privacy Gate paths (`runs/`, `runtime.db`, `local.overrides.json`) are
/// ALWAYS intercepted.
pub fn assess_permission_privacy_for_policy(
    tool_title: &str,
    raw_input: &Value,
    cwd: &str,
    policy: &str,
) -> (bool, Option<String>) {
    let wf_tool_opt = normalize_wf_tool_name(tool_title);
    let is_workspace_wf_tool = matches!(
        wf_tool_opt,
        Some("orlo_batch_search" | "orlo_batch_read" | "orlo_batch_edit" | "orlo_run_checks")
    );
    if let Some(wf_tool) = wf_tool_opt {
        if !is_workspace_wf_tool {
            return (SAFE_WF_READ_TOOLS.contains(&wf_tool), None);
        }
    }
    let serialized = match raw_input {
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    if is_sensitive_text(tool_title) || is_sensitive_text(&serialized) {
        return (
            false,
            Some("隐私门禁警告：该工具调用试图访问本地 runs/、runtime.db 或 local.overrides.json，可能绕过 Privacy Gate！请人工核实后再决定。".to_string()),
        );
    }
    if policy != "auto_all" {
        for cand in extract_candidate_paths(raw_input) {
            if path_escapes_workspace(cwd, &cand) {
                return (
                    false,
                    Some(format!(
                        "工作区越界警告：目标路径 `{}` 位于当前会话工作目录之外，已强制拦截人工审批。",
                        cand
                    )),
                );
            }
        }
    }
    let is_safe_read = wf_tool_opt
        .map(|t| SAFE_WF_READ_TOOLS.contains(&t))
        .unwrap_or(false);
    (is_safe_read, None)
}

pub fn should_auto_approve(
    policy: &str,
    is_safe_wf_read: bool,
    tool_kind: &str,
    privacy_warning: Option<&str>,
) -> Option<&'static str> {
    if privacy_warning.is_some() {
        return None;
    }
    if policy == "auto_all" {
        return Some("policy_auto_all");
    }
    let kind_low = tool_kind.trim().to_ascii_lowercase();
    if policy == "auto_wf_read" && is_safe_wf_read {
        return Some("policy_auto_wf_read");
    }
    if policy == "auto_safe_all"
        && (is_safe_wf_read || SAFE_ACP_READ_KINDS.contains(&kind_low.as_str()))
    {
        return Some("policy_auto_safe_all");
    }
    if policy == "auto_workspace_edit"
        && (is_safe_wf_read
            || SAFE_ACP_READ_KINDS.contains(&kind_low.as_str())
            || SAFE_ACP_EDIT_KINDS.contains(&kind_low.as_str()))
    {
        return Some("policy_auto_workspace_edit");
    }
    None
}

pub fn extract_param_patches(markdown_text: &str) -> Vec<Value> {
    let Ok(re) = Regex::new(r"(?is)```(?:wf_param_patch|json)\s*(\{.*?\})\s*```") else {
        return Vec::new();
    };
    let mut patches = Vec::new();
    for caps in re.captures_iter(markdown_text) {
        if let Some(m) = caps.get(1) {
            if let Ok(obj) = serde_json::from_str::<Value>(m.as_str()) {
                if obj.get("param_patch").and_then(|v| v.as_object()).is_some() {
                    patches.push(json!({
                        "param_patch": obj["param_patch"].clone(),
                        "diagnosis": obj.get("diagnosis").and_then(|v| v.as_str()).unwrap_or(""),
                    }));
                }
            }
        }
    }
    patches
}

fn extract_chunk_text(update: &Value) -> String {
    update
        .get("content")
        .filter(|c| c.get("type").and_then(|t| t.as_str()) == Some("text"))
        .and_then(|c| c.get("text"))
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string()
}

fn extract_tool_result_text(update: &Value) -> String {
    let mut parts = Vec::new();
    if let Some(arr) = update.get("content").and_then(|v| v.as_array()) {
        for item in arr {
            let inner = if item.get("type").and_then(|t| t.as_str()) == Some("content") {
                item.get("content").unwrap_or(item)
            } else {
                item
            };
            if inner.get("type").and_then(|t| t.as_str()) == Some("text") {
                if let Some(t) = inner.get("text").and_then(|v| v.as_str()) {
                    if !t.is_empty() {
                        parts.push(t.to_string());
                    }
                }
            }
        }
    }
    if parts.is_empty() {
        if let Some(raw_out) = update.get("rawOutput").filter(|v| !v.is_null()) {
            let txt = match raw_out {
                Value::String(s) => s.clone(),
                other => serde_json::to_string(other).unwrap_or_default(),
            };
            if !txt.is_empty() {
                parts.push(txt);
            }
        }
    }
    let joined = parts.join("\n").trim().to_string();
    if joined.chars().count() > 1500 {
        let prefix: String = joined.chars().take(1500).collect();
        format!("{}... [truncated]", prefix)
    } else {
        joined
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ReadFileFingerprint {
    mtime_ns: u128,
    byte_len: u64,
    line_count: usize,
    turn_index: u32,
    hit_count: u32,
}

fn is_snapshot_ignored_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        ".git"
            | "node_modules"
            | "target"
            | "runs"
            | "dist"
            | "dist-desktop"
            | "build"
            | "out"
            | ".venv"
            | "venv"
            | "__pycache__"
            | ".next"
            | ".turbo"
            | ".cache"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | "obj"
            | "objects"
            | "listings"
            | ".idea"
            | ".vscode"
            | "local.overrides.json"
            | "runtime.db"
            | "runtime.db-wal"
            | "runtime.db-shm"
    ) {
        return true;
    }
    lower.starts_with(".env") && lower != ".env.example"
}

fn detect_git_branch(cwd: &Path) -> Option<String> {
    let mut cur = Some(cwd);
    for _ in 0..4 {
        let dir = cur?;
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            if let Ok(head) = fs::read_to_string(dot_git.join("HEAD")) {
                return parse_git_head_branch(&head);
            }
        } else if dot_git.is_file() {
            if let Ok(pointer) = fs::read_to_string(&dot_git) {
                if let Some(rest) = pointer.trim().strip_prefix("gitdir:") {
                    let gd = PathBuf::from(rest.trim());
                    let resolved = if gd.is_absolute() { gd } else { dir.join(gd) };
                    if let Ok(head) = fs::read_to_string(resolved.join("HEAD")) {
                        return parse_git_head_branch(&head);
                    }
                }
            }
        }
        cur = dir.parent();
    }
    None
}

fn parse_git_head_branch(head: &str) -> Option<String> {
    let line = head.lines().next()?.trim();
    if let Some(r) = line.strip_prefix("ref: refs/heads/") {
        if !r.is_empty() {
            return Some(r.to_string());
        }
    }
    if line.len() >= 7 {
        return Some(format!("detached@{}", &line[..7]));
    }
    None
}

fn read_bounded_text(path: &Path, max_bytes: usize) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() as usize > max_bytes {
        return None;
    }
    fs::read_to_string(path).ok()
}

/// Generates a compact, deterministic (<1.2 KB, zero subprocess) workspace snapshot
/// injected once at session start (inspired by agy-fast SessionStart snapshots)
/// to avoid cold-start `ls` / `git status` / manifest-probing turns while preserving
/// prompt cache prefix alignment.
pub(crate) fn build_workspace_snapshot(cwd: &Path) -> String {
    if !cwd.is_dir() {
        return String::new();
    }
    let Ok(rd) = fs::read_dir(cwd) else {
        return String::new();
    };

    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_snapshot_ignored_name(&name) {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            dirs.push((name, path));
        } else {
            files.push(name);
        }
    }
    dirs.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));
    files.sort_by(|a, b| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()));

    let mut tree_parts: Vec<String> = Vec::new();
    let max_top_dirs = 10usize;
    for (name, path) in dirs.iter().take(max_top_dirs) {
        let mut sub_names: Vec<String> = Vec::new();
        if let Ok(sub_rd) = fs::read_dir(path) {
            for se in sub_rd.flatten() {
                let sname = se.file_name().to_string_lossy().to_string();
                if is_snapshot_ignored_name(&sname) {
                    continue;
                }
                if se.path().is_dir() {
                    sub_names.push(format!("{}/", sname));
                } else {
                    sub_names.push(sname);
                }
            }
        }
        sub_names.sort_by(|a, b| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()));
        if sub_names.is_empty() {
            tree_parts.push(format!("{}/", name));
        } else {
            let shown: Vec<String> = sub_names.iter().take(5).cloned().collect();
            let extra = if sub_names.len() > 5 {
                format!(", +{}", sub_names.len() - 5)
            } else {
                String::new()
            };
            tree_parts.push(format!("{}/({}{})", name, shown.join(", "), extra));
        }
    }
    let max_top_files = 8usize;
    for f in files.iter().take(max_top_files) {
        tree_parts.push(f.clone());
    }
    let omitted = dirs.len().saturating_sub(max_top_dirs) + files.len().saturating_sub(max_top_files);
    if omitted > 0 {
        tree_parts.push(format!("(+{}项)", omitted));
    }

    let mut manifests: Vec<String> = Vec::new();
    if let Some(cargo) = read_bounded_text(&cwd.join("Cargo.toml"), 16_384) {
        if cargo.contains("[workspace]") {
            manifests.push("Rust Workspace(Cargo.toml)".to_string());
        } else {
            manifests.push("Rust Crate(Cargo.toml)".to_string());
        }
    }
    if let Some(pkg) = read_bounded_text(&cwd.join("package.json"), 16_384) {
        if let Ok(v) = serde_json::from_str::<Value>(&pkg) {
            let scripts: Vec<String> = v
                .get("scripts")
                .and_then(|s| s.as_object())
                .map(|m| m.keys().take(6).cloned().collect())
                .unwrap_or_default();
            if scripts.is_empty() {
                manifests.push("Node(package.json)".to_string());
            } else {
                manifests.push(format!("npm scripts:[{}]", scripts.join(",")));
            }
        }
    }
    if cwd.join("pyproject.toml").is_file() {
        manifests.push("Python(pyproject.toml)".to_string());
    }
    if cwd.join("CMakeLists.txt").is_file() {
        manifests.push("CMake".to_string());
    }
    if files
        .iter()
        .any(|f| f.ends_with(".uvprojx") || f.ends_with(".uvproj"))
    {
        manifests.push("Keil uVision".to_string());
    }

    let branch = detect_git_branch(cwd).unwrap_or_else(|| "无 Git".to_string());
    let mut lines: Vec<String> = Vec::new();
    lines.push("[工作区启动快照]".to_string());
    if manifests.is_empty() {
        lines.push(format!("分支: {}", branch));
    } else {
        lines.push(format!("分支: {} | 工程: {}", branch, manifests.join("; ")));
    }
    if !tree_parts.is_empty() {
        lines.push(format!("目录: {}", tree_parts.join(", ")));
    }
    lines.push(
        "提效约定: 多条件检索优先用 orlo-runtime 的 orlo_batch_search，多文件/大纲精读用 orlo_batch_read(自带去重)，多处修改用 orlo_batch_edit，编译测试用 orlo_run_checks(自动压缩日志)。"
            .to_string(),
    );

    let full = lines.join("\n");
    if full.chars().count() > WORKSPACE_SNAPSHOT_MAX_CHARS {
        let mut clipped: String = full.chars().take(WORKSPACE_SNAPSHOT_MAX_CHARS - 3).collect();
        clipped.push_str("...");
        clipped
    } else {
        full
    }
}

fn short_path_tail(raw: &str) -> String {
    let norm = raw.replace('\\', "/");
    let parts: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();
    let tail = if parts.len() <= 2 {
        norm.trim().to_string()
    } else {
        parts[parts.len() - 2..].join("/")
    };
    if tail.chars().count() > 48 {
        let s: String = tail.chars().take(47).collect();
        format!("{}…", s)
    } else {
        tail
    }
}

fn summarize_handoff_tool_event(payload: &Value) -> (String, String) {
    let title = payload
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let raw_kind = payload
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("other");
    let eff_kind = infer_effective_tool_kind(raw_kind, title);
    let verb = match eff_kind.as_str() {
        "read" => "读取".to_string(),
        "search" => "检索".to_string(),
        "edit" | "write" => "修改".to_string(),
        "execute" => "执行".to_string(),
        "fetch" => "获取".to_string(),
        _ => {
            if title.is_empty() {
                "工具".to_string()
            } else {
                title.to_string()
            }
        }
    };

    let raw_input = payload.get("raw_input");
    let target = if let Some(obj) = raw_input.and_then(|v| v.as_object()) {
        if let Some(p) = ["path", "file_path", "filePath", "TargetFile", "AbsolutePath", "target"]
            .iter()
            .find_map(|k| obj.get(*k).and_then(|v| v.as_str()))
            .filter(|s| !s.trim().is_empty())
        {
            short_path_tail(p)
        } else if let Some(cmd) = ["command", "cmd", "CommandLine"]
            .iter()
            .find_map(|k| obj.get(*k).and_then(|v| v.as_str()))
            .filter(|s| !s.trim().is_empty())
        {
            let single = cmd.split_whitespace().collect::<Vec<_>>().join(" ");
            if single.chars().count() > 36 {
                format!("{}…", single.chars().take(35).collect::<String>())
            } else {
                single
            }
        } else if let Some(q) = ["pattern", "query", "Query", "Pattern"]
            .iter()
            .find_map(|k| obj.get(*k).and_then(|v| v.as_str()))
            .filter(|s| !s.trim().is_empty())
        {
            let single = q.split_whitespace().collect::<Vec<_>>().join(" ");
            if single.chars().count() > 36 {
                format!("{}…", single.chars().take(35).collect::<String>())
            } else {
                single
            }
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    if !target.is_empty() {
        return (verb, target);
    }
    // Extract trailing target from space-separated titles like "read_file Cargo.toml" or "edit main.c"
    if verb != title {
        if let Some((_, rest)) = title.split_once(' ') {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                return (verb, short_path_tail(trimmed));
            }
        }
    }
    (verb, String::new())
}

fn flush_handoff_tools(pending: &mut Vec<(String, String)>, items: &mut Vec<(String, String)>) {
    if pending.is_empty() {
        return;
    }
    let total_calls = pending.len();
    let mut grouped: Vec<(String, String, usize)> = Vec::new();
    for (verb, target) in pending.drain(..) {
        if let Some(entry) = grouped
            .iter_mut()
            .find(|(v, t, _)| *v == verb && *t == target)
        {
            entry.2 += 1;
        } else {
            grouped.push((verb, target, 1));
        }
    }
    let max_entries = 12usize;
    let mut parts: Vec<String> = Vec::new();
    for (verb, target, count) in grouped.iter().take(max_entries) {
        let base = if target.is_empty() {
            verb.clone()
        } else {
            format!("{} {}", verb, target)
        };
        if *count > 1 {
            parts.push(format!("{}×{}", base, count));
        } else {
            parts.push(base);
        }
    }
    if grouped.len() > max_entries {
        parts.push(format!("等共{}次操作", total_calls));
    }
    items.push(("工具汇总".to_string(), parts.join("、")));
}

fn extract_u64_keys(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<u64> {
    for &k in keys {
        if let Some(v) = obj.get(k) {
            if let Some(n) = v.as_u64() {
                return Some(n);
            }
            if let Some(f) = v.as_f64() {
                if f.is_finite() && f >= 0.0 {
                    return Some(f.round() as u64);
                }
            }
        }
    }
    None
}

fn extract_nested_cache_read(obj: &serde_json::Map<String, Value>) -> Option<u64> {
    if let Some(v) = extract_u64_keys(
        obj,
        &[
            "cachedReadTokens",
            "cacheReadTokens",
            "cacheReadInputTokens",
            "cachedTokens",
            "cached_read_tokens",
            "cache_read_tokens",
            "cache_read_input_tokens",
            "cached_tokens",
            "prompt_cache_hit_tokens",
            "promptCacheHitTokens",
        ],
    ) {
        return Some(v);
    }
    for detail_key in [
        "prompt_tokens_details",
        "promptTokensDetails",
        "input_tokens_details",
        "inputTokensDetails",
    ] {
        if let Some(sub) = obj.get(detail_key).and_then(|v| v.as_object()) {
            if let Some(v) = extract_u64_keys(
                sub,
                &["cached_tokens", "cachedTokens", "cache_read_tokens", "cachedReadTokens"],
            ) {
                return Some(v);
            }
        }
    }
    None
}

fn compute_cache_hit_pct(input: u64, cache_read: u64, cache_write: u64) -> Option<f64> {
    // Gemini / OpenAI / DeepSeek: `input` already includes `cache_read` (cache_read <= input).
    // Anthropic: `input` can exclude `cache_read` & `cache_write` (cache_read > input).
    let denom = if cache_read > input {
        input.saturating_add(cache_read).saturating_add(cache_write)
    } else {
        input
    };
    if denom == 0 {
        return None;
    }
    let pct = ((cache_read as f64) / (denom as f64) * 100.0).clamp(0.0, 100.0);
    Some((pct * 10.0).round() / 10.0)
}

/// Normalizes and merges ACP `usage_update` notifications and `session/prompt` `result.usage`
/// payloads (supporting ACP v1 camelCase, snake_case, OpenAI/Gemini/DeepSeek/Anthropic shapes)
/// and maintains cumulative + last-turn Prompt Cache hit rates.
pub(crate) fn merge_acp_usage(
    next: &mut serde_json::Map<String, Value>,
    raw: &Value,
    is_turn_result: bool,
) -> bool {
    let Some(obj) = raw.as_object() else {
        return false;
    };
    let mut changed = false;

    if let Some(used) = extract_u64_keys(obj, &["used", "contextUsed", "context_used"]) {
        next.insert("used".to_string(), json!(used));
        changed = true;
    }
    if let Some(size) = extract_u64_keys(obj, &["size", "contextSize", "context_size", "maxTokens"]) {
        if size > 0 {
            next.insert("size".to_string(), json!(size));
            changed = true;
        }
    }

    let in_tok = extract_u64_keys(
        obj,
        &["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"],
    );
    let out_tok = extract_u64_keys(
        obj,
        &["outputTokens", "output_tokens", "completionTokens", "completion_tokens"],
    );
    let cache_read = extract_nested_cache_read(obj);
    let cache_write = extract_u64_keys(
        obj,
        &[
            "cachedWriteTokens",
            "cacheWriteTokens",
            "cacheCreationInputTokens",
            "cached_write_tokens",
            "cache_write_tokens",
            "cache_creation_input_tokens",
        ],
    );
    let thought_tok = extract_u64_keys(obj, &["thoughtTokens", "thought_tokens"]);
    let total_tok = extract_u64_keys(obj, &["totalTokens", "total_tokens"]);

    if let Some(tps) = obj
        .get("tokens_per_sec")
        .or_else(|| obj.get("tokensPerSec"))
        .and_then(|v| v.as_f64())
    {
        if tps.is_finite() && tps > 0.0 {
            next.insert("tokens_per_sec".to_string(), json!(tps));
            changed = true;
        }
    }
    if let Some(cost) = obj
        .get("cost_usd")
        .and_then(|v| v.as_f64())
        .or_else(|| obj.get("cost").and_then(|c| c.get("amount")).and_then(|v| v.as_f64()))
    {
        if cost.is_finite() && cost >= 0.0 {
            next.insert("cost_usd".to_string(), json!(cost));
            changed = true;
        }
    }

    if is_turn_result {
        if let Some(v) = in_tok {
            let cum = next
                .get("cum_input_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("last_turn_input_tokens".to_string(), json!(v));
            next.insert("cum_input_tokens".to_string(), json!(cum));
            next.insert("input_tokens".to_string(), json!(cum));
            changed = true;
        }
        if let Some(v) = out_tok {
            let cum = next
                .get("cum_output_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("cum_output_tokens".to_string(), json!(cum));
            next.insert("output_tokens".to_string(), json!(cum));
            changed = true;
        }
        if let Some(v) = cache_read {
            let cum = next
                .get("cum_cache_read_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("last_turn_cache_read_tokens".to_string(), json!(v));
            next.insert("cum_cache_read_tokens".to_string(), json!(cum));
            next.insert("cache_read_tokens".to_string(), json!(cum));
            next.insert("cached_tokens".to_string(), json!(cum));
            changed = true;
        }
        if let Some(v) = cache_write {
            let cum = next
                .get("cum_cache_write_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("last_turn_cache_write_tokens".to_string(), json!(v));
            next.insert("cum_cache_write_tokens".to_string(), json!(cum));
            next.insert("cache_write_tokens".to_string(), json!(cum));
            changed = true;
        }
        if let Some(v) = thought_tok {
            let cum = next
                .get("thought_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("thought_tokens".to_string(), json!(cum));
            changed = true;
        }
        if let Some(v) = total_tok {
            let cum = next
                .get("cum_total_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("cum_total_tokens".to_string(), json!(cum));
            next.insert("total_tokens".to_string(), json!(cum));
            changed = true;
        }
    } else {
        if let Some(v) = in_tok {
            next.insert("input_tokens".to_string(), json!(v));
            changed = true;
        }
        if let Some(v) = out_tok {
            next.insert("output_tokens".to_string(), json!(v));
            changed = true;
        }
        if let Some(v) = cache_read {
            next.insert("cache_read_tokens".to_string(), json!(v));
            next.insert("cached_tokens".to_string(), json!(v));
            changed = true;
        }
        if let Some(v) = cache_write {
            next.insert("cache_write_tokens".to_string(), json!(v));
            changed = true;
        }
        if let Some(v) = thought_tok {
            next.insert("thought_tokens".to_string(), json!(v));
            changed = true;
        }
        if let Some(v) = total_tok {
            next.insert("total_tokens".to_string(), json!(v));
            changed = true;
        }
    }

    // Recompute last-turn and cumulative cache hit percentages when cache_read is known
    let last_in = next.get("last_turn_input_tokens").and_then(|v| v.as_u64());
    let last_cr = next.get("last_turn_cache_read_tokens").and_then(|v| v.as_u64());
    let last_cw = next
        .get("last_turn_cache_write_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if let (Some(li), Some(lc)) = (last_in, last_cr) {
        if let Some(pct) = compute_cache_hit_pct(li, lc, last_cw) {
            next.insert("last_turn_cache_hit_pct".to_string(), json!(pct));
        }
    }

    let eff_in = next
        .get("cum_input_tokens")
        .or_else(|| next.get("input_tokens"))
        .or_else(|| next.get("used"))
        .and_then(|v| v.as_u64());
    let eff_cr = next
        .get("cum_cache_read_tokens")
        .or_else(|| next.get("cache_read_tokens"))
        .or_else(|| next.get("cached_tokens"))
        .and_then(|v| v.as_u64());
    let eff_cw = next
        .get("cum_cache_write_tokens")
        .or_else(|| next.get("cache_write_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if let (Some(ei), Some(ec)) = (eff_in, eff_cr) {
        if let Some(pct) = compute_cache_hit_pct(ei, ec, eff_cw) {
            next.insert("cache_hit_pct".to_string(), json!(pct));
        }
    }

    changed
}

fn is_dsh_provider(provider_id: &str) -> bool {
    provider_id.to_ascii_lowercase().contains("dsh")
}

fn is_safe_session_filename(acp_session_id: &str) -> bool {
    let s = acp_session_id.trim();
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn dsh_projcache_session_path(acp_session_id: &str) -> Option<PathBuf> {
    if !is_safe_session_filename(acp_session_id) {
        return None;
    }
    if cfg!(test) && std::env::var_os("DSH_HOME").is_none() {
        return None;
    }
    let dsh_home = std::env::var("DSH_HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(crate::paths::user_home_dir()).join(".dsh"));
    Some(
        dsh_home
            .join("storages")
            .join("session_projcache")
            .join("sessions")
            .join(format!("{}.json", acp_session_id.trim())),
    )
}

fn enrich_dsh_projcache_usage_from_path(
    next: &mut serde_json::Map<String, Value>,
    path: &Path,
) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > 512 * 1024 {
        return false;
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let Some(token_row) = root
        .get("record")
        .and_then(|r| r.get("rows"))
        .and_then(|rows| rows.get("tokenUsage"))
    else {
        return false;
    };

    let seq = token_row.get("seq").and_then(|v| v.as_u64());
    if let Some(s) = seq {
        if next.get("_dsh_projcache_seq").and_then(|v| v.as_u64()) == Some(s)
            && next.get("cache_hit_pct").is_some()
        {
            return false;
        }
    }

    let Some(val) = token_row.get("val") else {
        return false;
    };
    let Some(totals) = val.get("totals").and_then(|v| v.as_object()) else {
        return false;
    };

    let uncached_in = extract_u64_keys(totals, &["uncachedInputTokens", "uncached_input_tokens"]).unwrap_or(0);
    let cache_read = extract_u64_keys(totals, &["cacheReadTokens", "cache_read_tokens"]).unwrap_or(0);
    let cache_write = extract_u64_keys(totals, &["cacheWriteTokens", "cache_write_tokens"]).unwrap_or(0);
    let out_tok = extract_u64_keys(totals, &["outputTokens", "output_tokens"]).unwrap_or(0);
    let total_in = uncached_in
        .saturating_add(cache_read)
        .saturating_add(cache_write);
    let total_all = total_in.saturating_add(out_tok);
    if total_in == 0 && out_tok == 0 {
        return false;
    }

    next.insert("uncached_input_tokens".to_string(), json!(uncached_in));
    next.insert("cum_input_tokens".to_string(), json!(total_in));
    next.insert("input_tokens".to_string(), json!(total_in));
    next.insert("cum_cache_read_tokens".to_string(), json!(cache_read));
    next.insert("cache_read_tokens".to_string(), json!(cache_read));
    next.insert("cached_tokens".to_string(), json!(cache_read));
    next.insert("cum_cache_write_tokens".to_string(), json!(cache_write));
    next.insert("cache_write_tokens".to_string(), json!(cache_write));
    next.insert("cum_output_tokens".to_string(), json!(out_tok));
    next.insert("output_tokens".to_string(), json!(out_tok));
    next.insert("cum_total_tokens".to_string(), json!(total_all));
    next.insert("total_tokens".to_string(), json!(total_all));

    if let Some(pct) = compute_cache_hit_pct(total_in, cache_read, cache_write) {
        next.insert("cache_hit_pct".to_string(), json!(pct));
    }

    if let Some(last_buckets) = val
        .get("last")
        .and_then(|l| l.get("buckets"))
        .and_then(|b| b.as_object())
    {
        let l_uncached = extract_u64_keys(
            last_buckets,
            &["uncachedInputTokens", "uncached_input_tokens"],
        )
        .unwrap_or(0);
        let l_cr = extract_u64_keys(last_buckets, &["cacheReadTokens", "cache_read_tokens"])
            .unwrap_or(0);
        let l_cw = extract_u64_keys(last_buckets, &["cacheWriteTokens", "cache_write_tokens"])
            .unwrap_or(0);
        let l_in = l_uncached.saturating_add(l_cr).saturating_add(l_cw);
        if l_in > 0 {
            next.insert("last_turn_input_tokens".to_string(), json!(l_in));
            next.insert("last_turn_cache_read_tokens".to_string(), json!(l_cr));
            next.insert("last_turn_cache_write_tokens".to_string(), json!(l_cw));
            if let Some(lpct) = compute_cache_hit_pct(l_in, l_cr, l_cw) {
                next.insert("last_turn_cache_hit_pct".to_string(), json!(lpct));
            }
        }
    }

    if let Some(s) = seq {
        next.insert("_dsh_projcache_seq".to_string(), json!(s));
    }
    true
}

/// `@deepseek-ai/dsh-acp` currently emits only `{ used, size }` on ACP `usage_update`
/// and `{ stopReason }` on `session/prompt`, omitting per-turn prompt cache token buckets
/// on the wire. DSH persists authoritative cumulative & latest-step cache stats in
/// `~/.dsh/storages/session_projcache/sessions/<acp_session_id>.json`; read that tiny
/// local projection when available so DeepSeek prompt-cache hit rates display accurately.
pub(crate) fn enrich_dsh_projcache_usage(
    next: &mut serde_json::Map<String, Value>,
    provider_id: &str,
    acp_session_id: Option<&str>,
) -> bool {
    if !is_dsh_provider(provider_id) {
        return false;
    }
    let Some(sid) = acp_session_id else {
        return false;
    };
    let Some(path) = dsh_projcache_session_path(sid) else {
        return false;
    };
    enrich_dsh_projcache_usage_from_path(next, &path)
}

struct PooledConnection {
    pool_key: (String, String),
    client: Arc<AcpClient>,
    multiplex: bool,
    acp_to_sup: Mutex<HashMap<String, String>>,
}

struct LiveSessionState {
    record: SupervisorSessionRow,
    context_preamble: String,
    context_sent: bool,
    thought_buf: String,
    msg_buf: String,
    tool_calls: HashMap<String, Value>,
    pending_permissions: HashMap<String, PendingPermissionEntry>,
    session_allow_always: HashSet<String>,
    session_reject_always: HashSet<String>,
    rejection_streak: HashMap<String, u32>,
    turn_index: u32,
    read_file_cache: HashMap<(PathBuf, usize, Option<usize>), ReadFileFingerprint>,
    active_turn: Option<tokio::task::JoinHandle<()>>,
    cancel_requested_at: Option<Instant>,
    suppress_autonomous_until: Option<Instant>,
}

struct LiveSession {
    conn: Arc<PooledConnection>,
    stream_tx: broadcast::Sender<Value>,
    state: Mutex<LiveSessionState>,
}

pub struct SupervisorManager {
    data_dir: PathBuf,
    global_events_tx: broadcast::Sender<Value>,
    api_endpoint: Mutex<(String, String)>,
    pool: Mutex<HashMap<(String, String), Arc<PooledConnection>>>,
    pool_lock: Mutex<()>,
    live: Mutex<HashMap<String, Arc<LiveSession>>>,
    auto_track_runs: std::sync::Mutex<std::collections::HashSet<String>>,
    self_weak: Mutex<Weak<SupervisorManager>>,
}

impl SupervisorManager {
    pub fn new(data_dir: PathBuf, global_events_tx: broadcast::Sender<Value>) -> Arc<Self> {
        let mgr = Arc::new(Self {
            data_dir,
            global_events_tx,
            api_endpoint: Mutex::new((String::new(), String::new())),
            pool: Mutex::new(HashMap::new()),
            pool_lock: Mutex::new(()),
            live: Mutex::new(HashMap::new()),
            auto_track_runs: std::sync::Mutex::new(std::collections::HashSet::new()),
            self_weak: Mutex::new(Weak::new()),
        });
        if let Ok(mut g) = mgr.self_weak.try_lock() {
            *g = Arc::downgrade(&mgr);
        }
        mgr
    }

    pub fn events_sender(&self) -> broadcast::Sender<Value> {
        self.global_events_tx.clone()
    }

    pub async fn set_api_endpoint(&self, base_url: String, token: String) {
        *self.api_endpoint.lock().await = (base_url, token);
    }

    pub fn active_session_count(&self) -> usize {
        self.live.try_lock().map(|g| g.len()).unwrap_or(0)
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

    /// Evicts and closes any cached pooled ACP connections for `provider_id` so updated CLI/env
    /// settings take effect immediately on the next session.
    pub async fn evict_provider_pool(&self, provider_id: &str) {
        let evicted: Vec<Arc<PooledConnection>> = {
            let mut pool = self.pool.lock().await;
            let keys: Vec<(String, String)> = pool
                .keys()
                .filter(|(pid, _)| pid == provider_id)
                .cloned()
                .collect();
            keys.into_iter().filter_map(|k| pool.remove(&k)).collect()
        };
        for pc in evicted {
            pc.client.close().await;
        }
    }

    pub fn resolve_default_provider_id(&self, requested: Option<&str>) -> Result<String, SupervisorError> {
        self.resolve_default_provider(requested)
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

    pub async fn emit_delegation_trace(&self, parent_session_id: &str, payload: Value) {
        let live_opt = self.live.lock().await.get(parent_session_id).cloned();
        if let Some(live) = live_opt {
            let st = live.state.lock().await;
            self.persist_and_emit(&live, &st.record, "delegation_event", payload);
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
    }

    fn resolve_default_provider(&self, requested: Option<&str>) -> Result<String, SupervisorError> {
        let providers = load_providers(&self.data_dir);
        if let Some(pid) = requested.map(str::trim).filter(|s| !s.is_empty()) {
            if providers.iter().any(|p| p.provider_id == pid) {
                return Ok(pid.to_string());
            }
            return Err(SupervisorError::bad_request(format!(
                "Unknown ACP provider: {}",
                pid
            )));
        }
        for preferred in [
            "agy-acp",
            "dsh-acp",
            "trae-acp",
            "codebuddy-acp",
            "claude-acp",
            "codex-acp",
            "opencode-acp",
        ] {
            if let Some(p) = providers.iter().find(|p| p.provider_id == preferred) {
                if p.enabled && p.resolved_argv.is_some() {
                    return Ok(p.provider_id.clone());
                }
            }
        }
        if let Some(p) = providers
            .iter()
            .find(|p| p.enabled && !p.is_builtin_mock && p.resolved_argv.is_some())
        {
            return Ok(p.provider_id.clone());
        }
        if let Some(p) = providers
            .iter()
            .find(|p| p.enabled && (p.is_builtin_mock || p.resolved_argv.is_some()))
        {
            return Ok(p.provider_id.clone());
        }
        Ok("mock-acp".to_string())
    }

    fn find_provider_spec(&self, provider_id: &str) -> Result<ResolvedAcpProvider, SupervisorError> {
        load_providers(&self.data_dir)
            .into_iter()
            .find(|p| p.provider_id == provider_id)
            .ok_or_else(|| SupervisorError::bad_request(format!("Unknown ACP provider: {}", provider_id)))
    }

    async fn build_mcp_servers(
        &self,
        workspace_cwd: Option<&Path>,
        supervision_mode: &str,
        disabled_mcp: Option<&HashSet<String>>,
    ) -> Value {
        let root_str = self.data_dir.to_string_lossy().to_string();
        let (api_url, api_token) = self.api_endpoint.lock().await.clone();
        let mut servers: Vec<Value> = Vec::new();

        // Action-plane `orlo-runtime` server (pure-Rust `orlo mcp`; no L2 approve tool exposed)
        let wf_bin = std::env::current_exe()
            .ok()
            .and_then(|exe| {
                let is_wf = exe
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(|s| s.eq_ignore_ascii_case("wf"))
                    .unwrap_or(false);
                if is_wf {
                    return Some(exe);
                }
                let parent = exe.parent()?;
                for name in ["orlo.exe", "wf"] {
                    let cand = parent.join(name);
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
                None
            })
            .or_else(|| {
                for rel in ["target/release/orlo.exe", "target/debug/orlo.exe", "target/release/wf", "target/debug/wf"] {
                    let cand = self.data_dir.join(rel);
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
                None
            })
            .map(|p| norm_slash(&p))
            .unwrap_or_else(|| "wf".to_string());
        let mut env_list = vec![json!({ "name": "ORLO_ROOT", "value": root_str })];
        if let Some(ws_cwd) = workspace_cwd {
            env_list.push(json!({
                "name": "ORLO_WORKSPACE_CWD",
                "value": norm_slash(ws_cwd)
            }));
        }
        if supervision_mode == "triage" {
            env_list.push(json!({
                "name": "ORLO_MCP_READONLY",
                "value": "1"
            }));
        }
        if !api_url.is_empty() {
            env_list.push(json!({ "name": "ORLO_API_URL", "value": api_url }));
        }
        if !api_token.is_empty() {
            env_list.push(json!({ "name": "ORLO_API_TOKEN", "value": api_token }));
        }
        servers.push(json!({
            "name": "orlo-runtime",
            "command": wf_bin,
            "args": ["mcp"],
            "env": env_list,
        }));

        // Attach all enabled MCP servers (custom mcp_servers.json + tools.json), respecting per-session disables
        for srv in crate::mcp::load_mcp_servers(&self.data_dir) {
            let enabled = srv.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            let builtin = srv.get("builtin").and_then(|v| v.as_bool()).unwrap_or(false);
            if builtin || !enabled {
                continue;
            }
            let name = srv
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if name.is_empty()
                || disabled_mcp
                    .map(|set| set.contains(name))
                    .unwrap_or(false)
            {
                continue;
            }
            let raw_cmd = srv
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .replace("${ORLO_ROOT}", &root_str);
            if raw_cmd.trim().is_empty() || raw_cmd.contains("${") {
                continue;
            }
            let args: Vec<Value> = srv
                .get("args")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| {
                            x.as_str()
                                .map(|s| json!(s.replace("${ORLO_ROOT}", &root_str)))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let mut env_list = Vec::new();
            if let Some(eobj) = srv.get("env").and_then(|v| v.as_object()) {
                for (k, v) in eobj {
                    if !k.trim().is_empty() {
                        let val_str = v
                            .as_str()
                            .unwrap_or("")
                            .replace("${ORLO_ROOT}", &root_str);
                        env_list.push(json!({ "name": k, "value": val_str }));
                    }
                }
            }
            servers.push(json!({
                "name": name,
                "command": raw_cmd,
                "args": args,
                "env": env_list,
            }));
        }
        Value::Array(servers)
    }

    async fn acquire_connection(
        &self,
        spec: &ResolvedAcpProvider,
        supervision_mode: &str,
    ) -> Result<Arc<PooledConnection>, SupervisorError> {
        let pool_key = (spec.provider_id.clone(), supervision_mode.to_string());
        let multiplex = spec.multiplex || spec.is_builtin_mock;

        let _guard = self.pool_lock.lock().await;
        if multiplex {
            if let Some(existing) = self.pool.lock().await.get(&pool_key).cloned() {
                if existing.client.is_running() {
                    return Ok(existing);
                }
            }
        }

        let weak_self = self.self_weak.lock().await.clone();
        let conn_holder: Arc<Mutex<Option<Arc<PooledConnection>>>> = Arc::new(Mutex::new(None));

        let ch_notif = Arc::clone(&conn_holder);
        let ws_notif = weak_self.clone();
        let on_notif: NotificationHandler = Arc::new(move |method, params| {
            let ch = Arc::clone(&ch_notif);
            let ws = ws_notif.clone();
            Box::pin(async move {
                let pc = ch.lock().await.clone();
                if let (Some(mgr), Some(pc)) = (ws.upgrade(), pc) {
                    mgr.handle_pooled_notification(pc, method, params).await;
                }
            })
        });

        let ch_req = Arc::clone(&conn_holder);
        let ws_req = weak_self.clone();
        let on_req: RequestHandler = Arc::new(move |method, params| {
            let ch = Arc::clone(&ch_req);
            let ws = ws_req.clone();
            Box::pin(async move {
                let pc = ch.lock().await.clone();
                match (ws.upgrade(), pc) {
                    (Some(mgr), Some(pc)) => mgr.handle_pooled_request(pc, method, params).await,
                    _ => Ok(json!({ "outcome": { "outcome": "cancelled" } })),
                }
            })
        });

        let ch_exit = Arc::clone(&conn_holder);
        let ws_exit = weak_self;
        let on_exit: ExitHandler = Arc::new(move |rc, stderr| {
            let ch = Arc::clone(&ch_exit);
            let ws = ws_exit.clone();
            Box::pin(async move {
                let pc = ch.lock().await.clone();
                if let (Some(mgr), Some(pc)) = (ws.upgrade(), pc) {
                    mgr.handle_pooled_exit(pc, rc, stderr).await;
                }
            })
        });

        let client = AcpClient::start_for_provider(
            spec,
            &self.data_dir,
            &self.data_dir,
            supervision_mode,
            Some(on_notif),
            Some(on_req),
            Some(on_exit),
        )
        .map_err(|e| SupervisorError::from_acp("Failed to start ACP/CLI engine", e))?;

        let pooled = Arc::new(PooledConnection {
            pool_key: pool_key.clone(),
            client: Arc::clone(&client),
            multiplex,
            acp_to_sup: Mutex::new(HashMap::new()),
        });
        *conn_holder.lock().await = Some(Arc::clone(&pooled));

        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));
        if let Err(err) = client.initialize(timeout).await {
            client.close().await;
            return Err(SupervisorError::from_acp(
                &format!("ACP initialization failed for '{}'", spec.provider_id),
                err,
            ));
        }

        if multiplex {
            self.pool.lock().await.insert(pool_key, Arc::clone(&pooled));
        }
        Ok(pooled)
    }

    fn serialize_session(rec: &SupervisorSessionRow, live_opt: Option<&LiveSession>, live_state: Option<&LiveSessionState>) -> Value {
        let is_live = live_opt.map(|l| l.conn.client.is_running()).unwrap_or(false);
        let can_resume = !is_live
            && rec
                .acp_session_id
                .as_deref()
                .map(|s| !s.is_empty())
                .unwrap_or(false);
        let pending_perms: Vec<Value> = live_state
            .map(|st| {
                st.pending_permissions
                    .values()
                    .map(|p| serde_json::to_value(&p.public).unwrap_or(json!({})))
                    .collect()
            })
            .unwrap_or_default();

        json!({
            "session_id": rec.session_id,
            "run_id": rec.run_id,
            "step_id": rec.step_id,
            "scope_kind": rec.scope_kind,
            "title": rec.title,
            "project_id": rec.project_id,
            "cwd": rec.cwd,
            "worktree_path": rec.worktree_path,
            "provider_id": rec.provider_id,
            "acp_session_id": rec.acp_session_id,
            "status": rec.status,
            "permission_policy": rec.permission_policy,
            "supervision_mode": rec.supervision_mode,
            "agent_info": rec.agent_info,
            "config_options": rec.config_options,
            "usage": rec.usage,
            "error": rec.error,
            "created_at": rec.created_at,
            "updated_at": rec.updated_at,
            "closed_at": rec.closed_at,
            "is_live": is_live,
            "live": is_live,
            "can_resume": can_resume,
            "auto_track": false,
            "shared_run_thread": rec.step_id.as_deref() == Some(RUN_TRACKER_STEP_ID),
            "pending_permissions": pending_perms,
            "_engine": "rust-native",
        })
    }

    fn publish_global_status(&self, rec: &SupervisorSessionRow) {
        let _ = self.global_events_tx.send(json!({
            "type": "supervisor_updated",
            "session_id": rec.session_id,
            "run_id": rec.run_id,
            "scope_kind": rec.scope_kind,
            "status": rec.status,
            "source": "rust-native",
        }));
    }

    fn persist_and_emit(
        &self,
        live: &LiveSession,
        rec: &SupervisorSessionRow,
        kind: &str,
        payload: Value,
    ) -> Option<SupervisorEventRow> {
        let ev = store::append_supervisor_event(
            &self.data_dir,
            &rec.session_id,
            rec.run_id.as_deref(),
            rec.step_id.as_deref(),
            kind,
            &payload,
        )
        .ok()?;
        let _ = live.stream_tx.send(json!({
            "type": "event",
            "event": ev,
        }));
        Some(ev)
    }

    fn flush_thought_buf(&self, live: &LiveSession, st: &mut LiveSessionState) {
        if st.thought_buf.is_empty() {
            return;
        }
        let text = std::mem::take(&mut st.thought_buf);
        self.persist_and_emit(live, &st.record, "assistant_thought", json!({ "text": text }));
    }

    fn flush_message_buf(&self, live: &LiveSession, st: &mut LiveSessionState) {
        if st.msg_buf.is_empty() {
            return;
        }
        let text = std::mem::take(&mut st.msg_buf);
        let patches = extract_param_patches(&text);
        let payload = if patches.is_empty() {
            json!({ "text": text })
        } else {
            json!({ "text": text, "suggested_patches": patches })
        };
        self.persist_and_emit(live, &st.record, "assistant_message", payload);
    }

    fn flush_buffers(&self, live: &LiveSession, st: &mut LiveSessionState) {
        self.flush_thought_buf(live, st);
        self.flush_message_buf(live, st);
    }

    async fn resolve_session_for_acp(
        &self,
        conn: &PooledConnection,
        params: &Value,
    ) -> Option<(String, Arc<LiveSession>)> {
        let acp_sid = params
            .get("sessionId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if acp_sid.is_empty() {
            return None;
        }
        let sup_sid = conn.acp_to_sup.lock().await.get(acp_sid).cloned()?;
        let live = self.live.lock().await.get(&sup_sid).cloned()?;
        Some((sup_sid, live))
    }

    async fn handle_pooled_notification(
        &self,
        conn: Arc<PooledConnection>,
        method: String,
        params: Value,
    ) {
        if method != "session/update" {
            return;
        }
        let Some((_sup_sid, live)) = self.resolve_session_for_acp(&conn, &params).await else {
            return;
        };
        let Some(update) = params.get("update").filter(|u| u.is_object()) else {
            return;
        };
        let utype = update
            .get("sessionUpdate")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let mut st = live.state.lock().await;
        let has_inflight_prompt = st
            .active_turn
            .as_ref()
            .map(|h| !h.is_finished())
            .unwrap_or(false);
        let suppress_autonomous = !has_inflight_prompt
            && st
                .suppress_autonomous_until
                .map(|until| Instant::now() < until)
                .unwrap_or(false);
        if suppress_autonomous
            && matches!(
                utype,
                "agent_thought_chunk" | "agent_message_chunk" | "tool_call" | "tool_call_update"
            )
        {
            return;
        }
        match utype {
            "agent_thought_chunk" => {
                let text = extract_chunk_text(update);
                if !text.is_empty() {
                    if !st.msg_buf.is_empty() {
                        self.flush_message_buf(&live, &mut st);
                    }
                    st.thought_buf.push_str(&text);
                    let _ = live.stream_tx.send(json!({
                        "type": "delta",
                        "channel": "thought",
                        "text": text,
                    }));
                }
            }
            "agent_message_chunk" => {
                let text = extract_chunk_text(update);
                if !text.is_empty() {
                    if !st.thought_buf.is_empty() {
                        self.flush_thought_buf(&live, &mut st);
                    }
                    st.msg_buf.push_str(&text);
                    let _ = live.stream_tx.send(json!({
                        "type": "delta",
                        "channel": "message",
                        "text": text,
                    }));
                }
            }
            "tool_call" => {
                self.flush_buffers(&live, &mut st);
                let tc_id = update
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| format!("tc_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]));
                let payload = json!({
                    "tool_call_id": tc_id,
                    "title": update.get("title").and_then(|v| v.as_str()).unwrap_or("tool"),
                    "kind": update.get("kind").and_then(|v| v.as_str()).unwrap_or("other"),
                    "raw_input": update.get("rawInput").cloned().unwrap_or(Value::Null),
                    "status": update.get("status").and_then(|v| v.as_str()).unwrap_or("in_progress"),
                });
                st.tool_calls.insert(tc_id, payload.clone());
                self.persist_and_emit(&live, &st.record, "tool_call", payload);
            }
            "tool_call_update" => {
                let tc_id = update
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let mut existing = st
                    .tool_calls
                    .get(&tc_id)
                    .cloned()
                    .unwrap_or_else(|| json!({ "tool_call_id": tc_id, "title": "tool", "kind": "other" }));
                if let Some(obj) = existing.as_object_mut() {
                    if let Some(t) = update.get("title").and_then(|v| v.as_str()) {
                        obj.insert("title".to_string(), json!(t));
                    }
                    if let Some(k) = update.get("kind").and_then(|v| v.as_str()) {
                        obj.insert("kind".to_string(), json!(k));
                    }
                    if let Some(ri) = update.get("rawInput") {
                        obj.insert("raw_input".to_string(), ri.clone());
                    }
                    obj.insert(
                        "status".to_string(),
                        json!(update.get("status").and_then(|v| v.as_str()).unwrap_or("completed")),
                    );
                }
                st.tool_calls.insert(tc_id.clone(), existing.clone());
                let result_text = extract_tool_result_text(update);
                let payload = json!({
                    "tool_call_id": tc_id,
                    "title": existing.get("title").cloned().unwrap_or(json!("tool")),
                    "kind": existing.get("kind").cloned().unwrap_or(json!("other")),
                    "raw_input": existing.get("raw_input").cloned().unwrap_or(Value::Null),
                    "status": existing.get("status").cloned().unwrap_or(json!("completed")),
                    "result_text": result_text,
                });
                self.persist_and_emit(&live, &st.record, "tool_call_update", payload);
            }
            "config_option_update" => {
                if let Some(opts) = update.get("configOptions").filter(|v| v.is_array()) {
                    st.record.config_options = opts.clone();
                    let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                    let _ = live.stream_tx.send(json!({
                        "type": "config_options",
                        "config_options": opts,
                    }));
                }
            }
            "usage_update" => {
                let mut next = st.record.usage.as_object().cloned().unwrap_or_default();
                let mut changed = merge_acp_usage(&mut next, update, false);
                if let Some(nested) = update.get("usage") {
                    changed |= merge_acp_usage(&mut next, nested, false);
                }
                changed |= enrich_dsh_projcache_usage(
                    &mut next,
                    &st.record.provider_id,
                    st.record.acp_session_id.as_deref(),
                );
                if changed {
                    st.record.usage = Value::Object(next);
                    let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                    let _ = live.stream_tx.send(json!({
                        "type": "usage",
                        "usage": st.record.usage,
                    }));
                }
            }
            _ => {}
        }
    }

    fn resolve_sandboxed_path(&self, cwd: &str, raw_path: &str) -> Result<PathBuf, String> {
        let base_raw = if cwd.trim().is_empty() {
            self.data_dir.clone()
        } else {
            PathBuf::from(cwd)
        };
        let base = fs::canonicalize(&base_raw).unwrap_or(base_raw);
        let req_p = PathBuf::from(raw_path);
        let joined = if req_p.is_absolute() {
            req_p
        } else {
            base.join(req_p)
        };
        let canon = if joined.exists() {
            fs::canonicalize(&joined).map_err(|e| format!("Invalid path: {}", e))?
        } else {
            let parent = joined
                .parent()
                .ok_or_else(|| "Invalid target path".to_string())?;
            let canon_parent =
                fs::canonicalize(parent).map_err(|e| format!("Parent dir unavailable: {}", e))?;
            let fname = joined
                .file_name()
                .ok_or_else(|| "Invalid target file name".to_string())?;
            canon_parent.join(fname)
        };
        if !canon.starts_with(&base) {
            return Err("Path escapes session workspace cwd".to_string());
        }
        let norm = norm_slash(&canon);
        if is_sensitive_text(&norm) || is_sensitive_text(raw_path) {
            return Err("Access denied by Privacy Gate (sensitive path)".to_string());
        }
        Ok(canon)
    }

    async fn wait_for_human_permission(
        &self,
        live: &Arc<LiveSession>,
        sup_sid: &str,
        tc_id: String,
        tool_title: String,
        tool_kind: String,
        raw_input: Value,
        options: Vec<Value>,
        privacy_warning: Option<String>,
    ) -> Value {
        let req_id = format!("perm_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let (tx, rx) = oneshot::channel();
        let pub_info = PendingPermissionPublic {
            request_id: req_id.clone(),
            session_id: sup_sid.to_string(),
            tool_call_id: tc_id,
            tool_title,
            tool_kind,
            raw_input,
            options,
            privacy_warning,
            created_at: now_iso_utc(),
        };
        {
            let mut st = live.state.lock().await;
            self.flush_buffers(live, &mut st);
            st.pending_permissions.insert(
                req_id.clone(),
                PendingPermissionEntry {
                    public: pub_info.clone(),
                    tx: Some(tx),
                },
            );
            st.record.status = "WAITING_PERMISSION".to_string();
            let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
            let pub_val = serde_json::to_value(&pub_info).unwrap_or(json!({}));
            self.persist_and_emit(live, &st.record, "permission_request", pub_val.clone());
            let _ = live
                .stream_tx
                .send(json!({ "type": "status", "status": "WAITING_PERMISSION" }));
            let mut evt_obj = pub_val.as_object().cloned().unwrap_or_default();
            evt_obj.insert("run_id".to_string(), json!(st.record.run_id));
            evt_obj.insert("session_id".to_string(), json!(sup_sid));
            let _ = self
                .global_events_tx
                .send(json!({ "type": "supervisor_permission", "payload": evt_obj }));
        }

        rx.await
            .unwrap_or_else(|_| json!({ "outcome": { "outcome": "cancelled" } }))
    }

    /// Requests interactive human approval on an active supervisor session (used by R3 multi-agent approval).
    /// Returns:
    /// - `Ok(Some(true))` if approved by human (or previously granted `allow_always` in this session)
    /// - `Ok(Some(false))` if rejected, cancelled, timed out, or session has `deny_all`
    /// - `Ok(None)` if `session_id` is not an active live interactive session
    pub async fn request_external_permission(
        &self,
        session_id: &str,
        tool_title: &str,
        tool_kind: &str,
        raw_input: Value,
        timeout_secs: u64,
    ) -> Result<Option<bool>, SupervisorError> {
        let Some(live) = self.live.lock().await.get(session_id).cloned() else {
            return Ok(None);
        };
        let perm_key = permission_approval_key(tool_kind, tool_title);
        let prev_status = {
            let st = live.state.lock().await;
            if st.record.permission_policy == "deny_all" {
                return Ok(Some(false));
            }
            if st.session_allow_always.contains(&perm_key) {
                return Ok(Some(true));
            }
            if st.session_reject_always.contains(&perm_key) {
                return Ok(Some(false));
            }
            st.record.status.clone()
        };

        let tc_id = format!("ext_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let options = vec![
            json!({ "optionId": "allow_once", "name": "允许一次", "kind": "allow_once" }),
            json!({ "optionId": "allow_always", "name": "本会话始终允许", "kind": "allow_always" }),
            json!({ "optionId": "reject_once", "name": "拒绝", "kind": "reject_once" }),
        ];

        let outcome_val = match tokio::time::timeout(
            Duration::from_secs(timeout_secs.clamp(5, 600)),
            self.wait_for_human_permission(
                &live,
                session_id,
                tc_id.clone(),
                tool_title.to_string(),
                tool_kind.to_string(),
                raw_input,
                options,
                None,
            ),
        )
        .await
        {
            Ok(v) => v,
            Err(_) => {
                let mut st = live.state.lock().await;
                let expired: Vec<String> = st
                    .pending_permissions
                    .iter()
                    .filter(|(_, p)| p.public.tool_call_id == tc_id)
                    .map(|(k, _)| k.clone())
                    .collect();
                for k in expired {
                    st.pending_permissions.remove(&k);
                }
                if st.pending_permissions.is_empty() && st.record.status == "WAITING_PERMISSION" {
                    st.record.status = prev_status;
                    let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                    let _ = live
                        .stream_tx
                        .send(json!({ "type": "status", "status": st.record.status }));
                    self.publish_global_status(&st.record);
                }
                return Ok(Some(false));
            }
        };

        {
            let mut st = live.state.lock().await;
            if st.pending_permissions.is_empty()
                && st.active_turn.is_none()
                && prev_status != "RUNNING"
                && (st.record.status == "RUNNING" || st.record.status == "WAITING_PERMISSION")
            {
                st.record.status = prev_status;
                let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                let _ = live
                    .stream_tx
                    .send(json!({ "type": "status", "status": st.record.status }));
                self.publish_global_status(&st.record);
            }
        }

        let outcome = outcome_val.get("outcome").unwrap_or(&outcome_val);
        let opt_id = outcome
            .get("optionId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        Ok(Some(opt_id == "allow_once" || opt_id == "allow_always"))
    }

    async fn handle_pooled_request(
        &self,
        conn: Arc<PooledConnection>,
        method: String,
        params: Value,
    ) -> Result<Value, String> {
        let Some((sup_sid, live)) = self.resolve_session_for_acp(&conn, &params).await else {
            return Ok(json!({ "outcome": { "outcome": "cancelled" } }));
        };

        match method.as_str() {
            "session/request_permission" => {
                let tc_param = params.get("toolCall").cloned().unwrap_or(json!({}));
                let tc_id = tc_param
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| format!("tc_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]));
                let options: Vec<Value> = params
                    .get("options")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();

                let (tool_title, raw_kind, raw_input, policy, session_cwd) = {
                    let st = live.state.lock().await;
                    let cached = st.tool_calls.get(&tc_id);
                    let title = tc_param
                        .get("title")
                        .and_then(|v| v.as_str())
                        .or_else(|| cached.and_then(|c| c.get("title")).and_then(|v| v.as_str()))
                        .unwrap_or(&tc_id)
                        .to_string();
                    let kind = tc_param
                        .get("kind")
                        .and_then(|v| v.as_str())
                        .or_else(|| cached.and_then(|c| c.get("kind")).and_then(|v| v.as_str()))
                        .unwrap_or("other")
                        .to_string();
                    let ri = tc_param
                        .get("rawInput")
                        .cloned()
                        .or_else(|| cached.and_then(|c| c.get("raw_input")).cloned())
                        .unwrap_or(Value::Null);
                    let cwd = st
                        .record
                        .worktree_path
                        .clone()
                        .or_else(|| st.record.cwd.clone())
                        .unwrap_or_default();
                    (title, kind, ri, st.record.permission_policy.clone(), cwd)
                };

                let tool_kind = infer_effective_tool_kind(&raw_kind, &tool_title);
                let perm_key = permission_approval_key(&tool_kind, &tool_title);
                let (is_safe_wf_read, privacy_warning) = assess_permission_privacy_for_policy(
                    &tool_title,
                    &raw_input,
                    &session_cwd,
                    &policy,
                );

                let find_allow_opt = || {
                    options.iter().find_map(|o| {
                        let k = o.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        if k == "allow_once" || k == "allow_always" {
                            o.get("optionId").and_then(|v| v.as_str()).map(String::from)
                        } else {
                            None
                        }
                    })
                };
                let find_reject_opt = || {
                    options.iter().find_map(|o| {
                        let k = o.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        if k == "reject_once" || k == "reject_always" {
                            o.get("optionId").and_then(|v| v.as_str()).map(String::from)
                        } else {
                            None
                        }
                    })
                };

                // 1. Check session-level allow_always / reject_always / policy / anti-storm circuit-breaker
                let pre_decision: Option<(&'static str, Value, String)> = {
                    let st = live.state.lock().await;
                    if privacy_warning.is_none() && st.session_allow_always.contains(&perm_key) {
                        find_allow_opt().map(|oid| {
                            (
                                "session_allow_always",
                                json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
                                oid,
                            )
                        })
                    } else if st.session_reject_always.contains(&perm_key) {
                        let (out, lbl) = match find_reject_opt() {
                            Some(oid) => (
                                json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
                                oid,
                            ),
                            None => (json!({ "outcome": { "outcome": "cancelled" } }), "cancelled".to_string()),
                        };
                        Some(("session_reject_always", out, lbl))
                    } else if let Some(actor) = should_auto_approve(
                        &policy,
                        is_safe_wf_read,
                        &tool_kind,
                        privacy_warning.as_deref(),
                    ) {
                        find_allow_opt().map(|oid| {
                            (
                                actor,
                                json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
                                oid,
                            )
                        })
                    } else if st
                        .pending_permissions
                        .values()
                        .any(|p| p.public.tool_call_id == tc_id)
                    {
                        Some((
                            "duplicate_dedup",
                            json!({ "outcome": { "outcome": "cancelled" } }),
                            "cancelled".to_string(),
                        ))
                    } else if st.rejection_streak.get(&perm_key).copied().unwrap_or(0)
                        >= PERMISSION_STORM_REJECTION_LIMIT
                    {
                        let (out, lbl) = match find_reject_opt() {
                            Some(oid) => (
                                json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
                                oid,
                            ),
                            None => (json!({ "outcome": { "outcome": "cancelled" } }), "cancelled".to_string()),
                        };
                        Some(("storm_circuit_breaker", out, lbl))
                    } else if st.pending_permissions.len() >= PERMISSION_MAX_PENDING_QUEUE {
                        let (out, lbl) = match find_reject_opt() {
                            Some(oid) => (
                                json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
                                oid,
                            ),
                            None => (json!({ "outcome": { "outcome": "cancelled" } }), "cancelled".to_string()),
                        };
                        Some(("permission_queue_full", out, lbl))
                    } else {
                        None
                    }
                };

                if let Some((actor, outcome_val, decision_lbl)) = pre_decision {
                    let req_id =
                        format!("perm_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
                    let is_silent_auto = matches!(
                        actor,
                        "policy_auto_all"
                            | "policy_auto_safe_all"
                            | "policy_auto_wf_read"
                            | "policy_auto_workspace_edit"
                            | "session_allow_always"
                    );
                    let st = live.state.lock().await;
                    // For silent policy/session auto-approvals, persist only the compact `permission_decision`
                    // audit row to halve SQLite event bloat during read-heavy sessions.
                    if !is_silent_auto {
                        self.persist_and_emit(
                            &live,
                            &st.record,
                            "permission_request",
                            json!({
                                "request_id": req_id,
                                "tool_call_id": tc_id,
                                "tool_title": tool_title,
                                "tool_kind": tool_kind,
                                "raw_input": raw_input,
                                "options": options,
                                "privacy_warning": privacy_warning,
                                "auto_approved": false,
                            }),
                        );
                    }
                    self.persist_and_emit(
                        &live,
                        &st.record,
                        "permission_decision",
                        json!({
                            "request_id": req_id,
                            "tool_call_id": tc_id,
                            "tool_title": tool_title,
                            "tool_kind": tool_kind,
                            "decision": decision_lbl,
                            "actor": actor,
                            "auto_approved": is_silent_auto,
                        }),
                    );
                    return Ok(outcome_val);
                }

                let res = self
                    .wait_for_human_permission(
                        &live,
                        &sup_sid,
                        tc_id,
                        tool_title,
                        tool_kind,
                        raw_input,
                        options,
                        privacy_warning,
                    )
                    .await;
                Ok(res)
            }
            "fs/read_text_file" => {
                let raw_path = params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing path".to_string())?;
                let cwd = {
                    let st = live.state.lock().await;
                    st.record
                        .worktree_path
                        .clone()
                        .or_else(|| st.record.cwd.clone())
                        .unwrap_or_else(|| self.data_dir.to_string_lossy().to_string())
                };
                let target = self.resolve_sandboxed_path(&cwd, raw_path)?;
                let start_line = params
                    .get("line")
                    .and_then(|v| v.as_u64())
                    .map(|n| n.saturating_sub(1) as usize)
                    .unwrap_or(0);
                let limit = params
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);

                let file_meta = fs::metadata(&target).ok().and_then(|m| {
                    let mtime_ns = m
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_nanos())?;
                    Some((mtime_ns, m.len()))
                });

                let cache_key = (target.clone(), start_line, limit);
                if let Some((mtime_ns, byte_len)) = file_meta {
                    let mut st = live.state.lock().await;
                    let cur_turn = st.turn_index;
                    if let Some(fp) = st.read_file_cache.get_mut(&cache_key) {
                        if fp.mtime_ns == mtime_ns
                            && fp.byte_len == byte_len
                            && cur_turn.saturating_sub(fp.turn_index) <= READ_DEDUP_TURN_WINDOW
                        {
                            fp.hit_count = fp.hit_count.saturating_add(1);
                            let range_desc = match (start_line, limit) {
                                (0, None) => "全文".to_string(),
                                (s, Some(l)) => format!("第 {}-{} 行", s + 1, s + l),
                                (s, None) => format!("第 {} 行起", s + 1),
                            };
                            let stub = format!(
                                "[未变更跳过重传] `{}`（{}，共 {} 行 / {} 字节）与本次会话前次读取完全一致（mtime 未变，第 {} 次命中去重缓存），请直接沿用上文已读取内容。",
                                short_path_tail(raw_path),
                                range_desc,
                                fp.line_count,
                                fp.byte_len,
                                fp.hit_count
                            );
                            return Ok(json!({ "content": stub }));
                        }
                    }
                }

                let content = fs::read_to_string(&target)
                    .map_err(|e| format!("Failed to read {}: {}", raw_path, e))?;
                let total_lines = content.lines().count();
                let sliced = if start_line > 0 || limit.is_some() {
                    let lines: Vec<&str> = content.lines().collect();
                    let end = limit
                        .map(|l| (start_line + l).min(lines.len()))
                        .unwrap_or(lines.len());
                    if start_line >= lines.len() {
                        String::new()
                    } else {
                        lines[start_line..end].join("\n")
                    }
                } else {
                    content
                };
                if let Some((mtime_ns, byte_len)) = file_meta {
                    if sliced.len() >= READ_DEDUP_MIN_BYTES {
                        let mut st = live.state.lock().await;
                        if st.read_file_cache.len() >= READ_DEDUP_MAX_ENTRIES {
                            st.read_file_cache.clear();
                        }
                        let cur_turn = st.turn_index;
                        st.read_file_cache.insert(
                            cache_key,
                            ReadFileFingerprint {
                                mtime_ns,
                                byte_len,
                                line_count: total_lines,
                                turn_index: cur_turn,
                                hit_count: 0,
                            },
                        );
                    }
                }
                let gate = PrivacyGate::from_data_dir(&self.data_dir);
                Ok(json!({ "content": gate.sanitize_text(&sliced) }))
            }
            "fs/write_text_file" => {
                let raw_path = params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing path".to_string())?;
                let content = params
                    .get("content")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing content".to_string())?;
                let (cwd, mode, policy) = {
                    let st = live.state.lock().await;
                    (
                        st.record
                            .worktree_path
                            .clone()
                            .or_else(|| st.record.cwd.clone())
                            .unwrap_or_else(|| self.data_dir.to_string_lossy().to_string()),
                        st.record.supervision_mode.clone(),
                        st.record.permission_policy.clone(),
                    )
                };
                if mode == "triage" {
                    return Err("Write operations are disabled in triage mode".to_string());
                }
                let target = self.resolve_sandboxed_path(&cwd, raw_path)?;
                let write_perm_key = permission_approval_key("edit", "write_file");
                let auto_write = policy == "auto_all"
                    || policy == "auto_workspace_edit"
                    || live.state.lock().await.session_allow_always.contains(&write_perm_key);
                if !auto_write {
                    let perm = self
                        .wait_for_human_permission(
                            &live,
                            &sup_sid,
                            format!("fs_write_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
                            format!("write_file {}", raw_path),
                            "edit".to_string(),
                            json!({ "path": raw_path, "bytes": content.len() }),
                            vec![
                                json!({ "optionId": "allow_once", "name": "允许写入", "kind": "allow_once" }),
                                json!({ "optionId": "allow_always", "name": "本会话始终允许写入", "kind": "allow_always" }),
                                json!({ "optionId": "reject_once", "name": "拒绝", "kind": "reject_once" }),
                            ],
                            None,
                        )
                        .await;
                    let opt = perm
                        .get("outcome")
                        .and_then(|o| o.get("optionId"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if opt != "allow_once" && opt != "allow_always" {
                        return Err("File write rejected or cancelled by human".to_string());
                    }
                }
                if let Some(parent) = target.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                fs::write(&target, content)
                    .map_err(|e| format!("Failed to write {}: {}", raw_path, e))?;
                live.state
                    .lock()
                    .await
                    .read_file_cache
                    .retain(|(p, _, _), _| p != &target);
                Ok(json!({}))
            }
            other => Err(format!("Unsupported client request method: {}", other)),
        }
    }

    async fn handle_pooled_exit(
        &self,
        conn: Arc<PooledConnection>,
        rc: Option<i32>,
        stderr_text: String,
    ) {
        {
            let mut pool = self.pool.lock().await;
            if let Some(existing) = pool.get(&conn.pool_key) {
                if Arc::ptr_eq(existing, &conn) {
                    pool.remove(&conn.pool_key);
                }
            }
        }
        let sup_ids: Vec<String> = conn.acp_to_sup.lock().await.values().cloned().collect();
        for sid in sup_ids {
            let live_opt = self.live.lock().await.remove(&sid);
            if let Some(live) = live_opt {
                let mut st = live.state.lock().await;
                self.flush_buffers(&live, &mut st);
                for (_, mut perm) in st.pending_permissions.drain() {
                    if let Some(tx) = perm.tx.take() {
                        let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                    }
                }
                if st.record.status != "CLOSED" {
                    let abnormal = !matches!(rc, None | Some(0));
                    st.record.status = if abnormal {
                        "ERROR".to_string()
                    } else {
                        "CLOSED".to_string()
                    };
                    if abnormal {
                        let tail: String = stderr_text
                            .chars()
                            .rev()
                            .take(300)
                            .collect::<Vec<_>>()
                            .into_iter()
                            .rev()
                            .collect();
                        st.record.error = Some(format!("ACP process exited (rc={:?}): {}", rc, tail));
                    }
                    st.record.closed_at = Some(now_iso_utc());
                    let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                    let _ = live.stream_tx.send(json!({
                        "type": "status",
                        "status": st.record.status,
                        "error": st.record.error,
                    }));
                    let _ = live.stream_tx.send(json!({ "type": "closed" }));
                    self.publish_global_status(&st.record);
                }
            }
        }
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
        let scope_kind = opts.scope_kind.unwrap_or_else(|| "thread".to_string());
        if scope_kind != "thread"
            && scope_kind != "bot"
            && scope_kind != "copilot"
            && scope_kind != "run_supervisor"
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
        let title = opts
            .title
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{}:{}", scope_kind, provider_id));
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
        let mem_block = if opts.inject_memory.unwrap_or(true) {
            store::build_memory_preamble(&self.data_dir, record.project_id.as_deref(), 8, 2200)
        } else {
            String::new()
        };
        let mut preamble = if has_workspace_binding {
            format!(
                "你正在 Personal AI Workbench 中运行（scope=`{}`，title=`{}`）。\n当前工作目录：`{}`{}。\n你可通过挂载的 orlo-runtime MCP 查询知识库、检索或更新本地记忆库、启动/检查确定性工作流或提交进化提案，但不得绕过 L2 人工门禁。",
                scope_kind,
                title,
                cwd_norm,
                worktree_path
                    .as_deref()
                    .map(|wt| format!("（独立 Git Worktree：`{}`）", wt))
                    .unwrap_or_default()
            )
        } else {
            format!(
                "你正在 Personal AI Workbench 中运行（scope=`{}`，title=`{}`）。\n当前为无项目自由对话模式（未绑定特定代码仓库，请直接围绕操作员问题回答，切勿默认假定操作员在询问工作台本身源码）。\n你可通过挂载的 orlo-runtime MCP 查询知识库、检索或更新本地记忆库、启动/检查确定性工作流，但不得绕过 L2 人工门禁。",
                scope_kind, title
            )
        };
        if let Some(extra) = opts
            .extra_preamble
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            preamble.push_str("\n\n");
            preamble.push_str(extra);
        }
        if !mem_block.is_empty() {
            preamble.push_str("\n\n");
            preamble.push_str(&mem_block);
        }
        if has_workspace_binding {
            let ws_snapshot = build_workspace_snapshot(&effective_cwd);
            if !ws_snapshot.is_empty() {
                let gate = PrivacyGate::from_data_dir(&self.data_dir);
                preamble.push_str("\n\n");
                preamble.push_str(&gate.sanitize_text(&ws_snapshot));
            }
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

        let disabled_mcp_set: Option<HashSet<String>> = opts.disabled_mcp_servers.as_ref().map(|v| {
            v.iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        });
        let mcp_servers = if spec.pass_mcp_servers && !spec.is_builtin_mock {
            self.build_mcp_servers(Some(&effective_cwd), &mode, disabled_mcp_set.as_ref())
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
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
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
        let rows = store::list_supervisor_sessions(&self.data_dir, scope_kind, project_id, limit)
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

    /// Builds a PrivacyGate-sanitized handoff transcript from persisted SQLite history
    /// for mid-session ACP switching or `fresh_continuation` resumes.
    /// Keeps the opening goal + as many recent turns as fit within `HANDOFF_MAX_CHARS`.
    fn build_handoff_context_preamble(
        &self,
        rec: &SupervisorSessionRow,
        effective_cwd: &Path,
        from_provider: Option<&str>,
    ) -> (String, usize, usize, usize) {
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

        let (events, _, _) =
            store::list_latest_supervisor_events(&self.data_dir, &rec.session_id, 600)
                .unwrap_or_default();

        let mut items: Vec<(String, String)> = Vec::new();
        let mut pending_tools: Vec<(String, String)> = Vec::new();
        for ev in &events {
            match ev.kind.as_str() {
                "user_message" => {
                    flush_handoff_tools(&mut pending_tools, &mut items);
                    let txt = ev.payload.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !txt.is_empty() {
                        let clipped: String = txt.chars().take(1200).collect();
                        items.push(("操作员".to_string(), clipped));
                    }
                }
                "assistant_message" => {
                    flush_handoff_tools(&mut pending_tools, &mut items);
                    let txt = ev.payload.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !txt.is_empty() {
                        let clipped: String = txt.chars().take(1600).collect();
                        items.push(("助手".to_string(), clipped));
                    }
                }
                "tool_call" => {
                    let title = ev.payload.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !title.is_empty() {
                        pending_tools.push(summarize_handoff_tool_event(&ev.payload));
                    }
                }
                _ => {}
            }
        }
        flush_handoff_tools(&mut pending_tools, &mut items);

        if items.is_empty() {
            return (base_header, 0, 0, 0);
        }

        let gate = PrivacyGate::from_data_dir(&self.data_dir);
        let formatted: Vec<String> = items
            .into_iter()
            .map(|(role, body)| format!("【{}】{}", role, gate.sanitize_text(&body)))
            .collect();

        let mut kept_tail: Vec<String> = Vec::new();
        let mut used_chars: usize = base_header.chars().count() + 120;
        let first_line = formatted.first().cloned().unwrap_or_default();
        let first_len = first_line.chars().count();

        let mut tail_start = formatted.len();
        for idx in (1..formatted.len()).rev() {
            let line_len = formatted[idx].chars().count() + 2;
            if used_chars + first_len + line_len > HANDOFF_MAX_CHARS && !kept_tail.is_empty() {
                break;
            }
            used_chars += line_len;
            kept_tail.push(formatted[idx].clone());
            tail_start = idx;
        }
        kept_tail.reverse();

        let omitted = tail_start.saturating_sub(1);
        let mut transcript_lines: Vec<String> = Vec::new();
        if !first_line.is_empty() {
            transcript_lines.push(first_line);
        }
        if omitted > 0 {
            transcript_lines.push(format!("... [中间省略 {} 条较早记录，已保留初始目标与最近上下文] ...", omitted));
        }
        transcript_lines.extend(kept_tail);

        let handoff_turns = transcript_lines
            .iter()
            .filter(|l| l.starts_with("【操作员】"))
            .count();
        let transcript = transcript_lines.join("\n");
        let full = format!(
            "{}\n\n[以下是本次会话此前经过隐私脱敏的历史上下文，请无缝承接并继续完成任务]\n{}\n[历史上下文结束]",
            base_header, transcript
        );
        let chars = full.chars().count();
        (full, handoff_turns, omitted, chars)
    }

    pub async fn resume_session(&self, session_id: &str) -> Result<Value, SupervisorError> {
        if let Some(existing) = self.live.lock().await.get(session_id).cloned() {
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
            self.build_mcp_servers(Some(&effective_cwd), &rec.supervision_mode, None)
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
                        resumed_mode = "acp_load";
                        conn.client
                            .load_session(prev_sid, &effective_cwd, mcp_servers.clone(), timeout)
                            .await
                            .unwrap_or_default()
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
                resumed_mode = "acp_load";
                conn.client
                    .load_session(prev_sid, &effective_cwd, mcp_servers.clone(), timeout)
                    .await
                    .map_err(|e| SupervisorError::from_acp("Failed to load session", e))?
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
            .or_else(|| rec.acp_session_id.clone())
            .unwrap_or_default();
        rec.acp_session_id = if acp_sid.is_empty() {
            None
        } else {
            Some(acp_sid.clone())
        };
        rec.agent_info = conn.client.agent_info().await;
        if let Some(opts) = acp_res.get("configOptions").filter(|v| v.is_array()) {
            rec.config_options = opts.clone();
        }
        rec.status = "READY".to_string();
        rec.error = None;
        rec.closed_at = None;
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;

        let (preamble, _, _, _) = if resumed_mode == "fresh_continuation" {
            self.build_handoff_context_preamble(&rec, &effective_cwd, None)
        } else {
            (
                format!(
                    "你正在 Personal AI Workbench 的日常会话模式（scope={}，title={}）中协助操作员。\n工作目录：`{}`。",
                    rec.scope_kind,
                    rec.title,
                    norm_slash(&effective_cwd)
                ),
                0,
                0,
                0,
            )
        };
        let (stream_tx, _) = broadcast::channel(512);
        let live = Arc::new(LiveSession {
            conn: Arc::clone(&conn),
            stream_tx,
            state: Mutex::new(LiveSessionState {
                record: rec.clone(),
                context_preamble: preamble,
                context_sent: resumed_mode == "acp_resume" || resumed_mode == "acp_load",
                thought_buf: String::new(),
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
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
            self.build_mcp_servers(Some(&effective_cwd), &rec.supervision_mode, None)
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
            for (_, mut perm) in st.pending_permissions.drain() {
                if let Some(tx) = perm.tx.take() {
                    let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                }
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
                msg_buf: String::new(),
                tool_calls: HashMap::new(),
                pending_permissions: HashMap::new(),
                session_allow_always: HashSet::new(),
                session_reject_always: HashSet::new(),
                rejection_streak: HashMap::new(),
                turn_index: 0,
                read_file_cache: HashMap::new(),
                active_turn: None,
                cancel_requested_at: None,
                suppress_autonomous_until: None,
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

    fn detect_image_mime(bytes: &[u8], content_type: Option<&str>, filename: &str) -> Option<(&'static str, &'static str)> {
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

    fn attachments_dir(&self) -> PathBuf {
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
        _refresh_snapshot: bool,
        attachments: &[PromptAttachment],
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

        let (acp_sid, outbound, serialized) = {
            let mut st = live.state.lock().await;
            if let Some(ref handle) = st.active_turn {
                if !handle.is_finished() {
                    return Err(SupervisorError::bad_request(
                        "当前会话正在生成回复，请等待完成或先点击「打断」。",
                    ));
                }
            }
            if let Some(sid) = step_id.filter(|s| !s.trim().is_empty()) {
                st.record.step_id = Some(sid.to_string());
            }
            st.rejection_streak.clear();
            st.cancel_requested_at = None;
            st.suppress_autonomous_until = None;
            st.turn_index = st.turn_index.saturating_add(1);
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
            let outbound = if !st.context_sent {
                st.context_sent = true;
                format!(
                    "{}\n---\n操作员消息：\n{}{}",
                    st.context_preamble, focus_hint, body_with_refs
                )
            } else {
                format!("{}{}", focus_hint, body_with_refs)
            };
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
            )
        };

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
            let mut st = live_turn.state.lock().await;
            mgr.flush_buffers(&live_turn, &mut st);
            match res {
                Ok(val) => {
                    let mut next = st.record.usage.as_object().cloned().unwrap_or_default();
                    let mut usage_changed = false;
                    if let Some(usage_obj) = val.get("usage").filter(|v| v.is_object()) {
                        usage_changed |= merge_acp_usage(&mut next, usage_obj, true);
                    }
                    usage_changed |= enrich_dsh_projcache_usage(
                        &mut next,
                        &st.record.provider_id,
                        Some(acp_sid.as_str()),
                    );
                    if usage_changed {
                        st.record.usage = Value::Object(next);
                        let _ = store::save_supervisor_session(&mgr.data_dir, &mut st.record);
                        let _ = live_turn.stream_tx.send(json!({
                            "type": "usage",
                            "usage": st.record.usage,
                        }));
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
                                st_post.record.usage = Value::Object(next_post);
                                let _ = store::save_supervisor_session(
                                    &mgr_post.data_dir,
                                    &mut st_post.record,
                                );
                                let _ = live_post.stream_tx.send(json!({
                                    "type": "usage",
                                    "usage": st_post.record.usage,
                                }));
                            }
                        });
                    }
                    let stop_reason = val
                        .get("stopReason")
                        .and_then(|v| v.as_str())
                        .unwrap_or("end_turn");
                    mgr.persist_and_emit(
                        &live_turn,
                        &st.record,
                        "turn_end",
                        json!({ "stop_reason": stop_reason }),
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
                }
                Err(err) => {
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
            self.persist_and_emit(
                &live,
                &st.record,
                "turn_end",
                json!({ "stop_reason": "cancelled", "autonomous": true }),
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
                self.persist_and_emit(
                    &live,
                    &st.record,
                    "turn_end",
                    json!({ "stop_reason": "force_cancelled" }),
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

    pub async fn resolve_permission(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<&str>,
        cancelled: bool,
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
        let Some(mut perm) = st.pending_permissions.remove(request_id) else {
            return Err(SupervisorError::not_found(format!(
                "Permission request not found or already resolved: {}",
                request_id
            )));
        };

        let (outcome, decision_label, selected_kind) =
            if cancelled || option_id.map(str::is_empty).unwrap_or(true) {
                (
                    json!({ "outcome": "cancelled" }),
                    "cancelled".to_string(),
                    "cancelled".to_string(),
                )
            } else {
                let oid = option_id.unwrap();
                let valid_ids: Vec<String> = perm
                    .public
                    .options
                    .iter()
                    .filter_map(|o| o.get("optionId").and_then(|v| v.as_str()).map(String::from))
                    .collect();
                if !valid_ids.is_empty() && !valid_ids.iter().any(|s| s == oid) {
                    st.pending_permissions.insert(request_id.to_string(), perm);
                    return Err(SupervisorError::bad_request(format!(
                        "Invalid option_id '{}'; expected one of {:?}",
                        oid, valid_ids
                    )));
                }
                let kind_str = perm
                    .public
                    .options
                    .iter()
                    .find(|o| o.get("optionId").and_then(|v| v.as_str()) == Some(oid))
                    .and_then(|o| o.get("kind").and_then(|v| v.as_str()))
                    .unwrap_or(oid)
                    .to_string();
                (
                    json!({ "outcome": "selected", "optionId": oid }),
                    oid.to_string(),
                    kind_str,
                )
            };

        let perm_key = permission_approval_key(&perm.public.tool_kind, &perm.public.tool_title);
        let has_privacy_warn = perm.public.privacy_warning.is_some();

        if let Some(tx) = perm.tx.take() {
            let _ = tx.send(json!({ "outcome": outcome }));
        }
        self.persist_and_emit(
            &live,
            &st.record,
            "permission_decision",
            json!({
                "request_id": request_id,
                "tool_call_id": perm.public.tool_call_id,
                "tool_title": perm.public.tool_title,
                "decision": decision_label,
                "actor": "human",
            }),
        );

        if selected_kind == "allow_always" && !has_privacy_warn {
            st.session_allow_always.insert(perm_key.clone());
            st.session_reject_always.remove(&perm_key);
            st.rejection_streak.remove(&perm_key);
            let queued_keys: Vec<String> = st
                .pending_permissions
                .iter()
                .filter(|(_, p)| {
                    p.public.privacy_warning.is_none()
                        && permission_approval_key(&p.public.tool_kind, &p.public.tool_title) == perm_key
                })
                .map(|(k, _)| k.clone())
                .collect();
            for qk in queued_keys {
                if let Some(mut qp) = st.pending_permissions.remove(&qk) {
                    let q_oid = qp
                        .public
                        .options
                        .iter()
                        .find_map(|o| {
                            let k = o.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                            if k == "allow_once" || k == "allow_always" {
                                o.get("optionId").and_then(|v| v.as_str()).map(String::from)
                            } else {
                                None
                            }
                        })
                        .unwrap_or_else(|| decision_label.clone());
                    if let Some(qtx) = qp.tx.take() {
                        let _ = qtx.send(json!({ "outcome": { "outcome": "selected", "optionId": q_oid } }));
                    }
                    self.persist_and_emit(
                        &live,
                        &st.record,
                        "permission_decision",
                        json!({
                            "request_id": qk,
                            "tool_call_id": qp.public.tool_call_id,
                            "tool_title": qp.public.tool_title,
                            "decision": q_oid,
                            "actor": "session_allow_always",
                        }),
                    );
                }
            }
        } else if selected_kind == "reject_always" {
            st.session_reject_always.insert(perm_key.clone());
            st.session_allow_always.remove(&perm_key);
        } else if selected_kind == "allow_once" {
            st.rejection_streak.remove(&perm_key);
        } else {
            let cnt = st.rejection_streak.entry(perm_key).or_insert(0);
            *cnt = cnt.saturating_add(1);
        }
        if st.pending_permissions.is_empty() && st.record.status == "WAITING_PERMISSION" {
            st.record.status = "RUNNING".to_string();
            let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
            let _ = live
                .stream_tx
                .send(json!({ "type": "status", "status": "RUNNING" }));
            self.publish_global_status(&st.record);
        }
        Ok(Self::serialize_session(&st.record, Some(&live), Some(&st)))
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
        if let Some(opts) = res.get("configOptions").filter(|v| v.is_array()) {
            st.record.config_options = opts.clone();
            let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
            let _ = live.stream_tx.send(json!({
                "type": "config_options",
                "config_options": opts,
            }));
        }
        Ok(Self::serialize_session(&st.record, Some(&live), Some(&st)))
    }

    pub async fn update_permission_policy(
        &self,
        session_id: &str,
        policy: &str,
    ) -> Result<Value, SupervisorError> {
        if !VALID_PERMISSION_POLICIES.contains(&policy) {
            return Err(SupervisorError::bad_request(format!(
                "Invalid permission_policy: {}",
                policy
            )));
        }
        let live_opt = self.live.lock().await.get(session_id).cloned();
        if let Some(live) = live_opt {
            let mut st = live.state.lock().await;
            st.record.permission_policy = policy.to_string();
            let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
            let _ = live.stream_tx.send(json!({
                "type": "policy",
                "permission_policy": policy,
            }));
            return Ok(Self::serialize_session(&st.record, Some(&live), Some(&st)));
        }
        let Some(mut rec) = store::get_supervisor_session(&self.data_dir, session_id)
            .map_err(SupervisorError::internal)?
        else {
            return Err(SupervisorError::not_found(format!(
                "Supervisor session '{}' not found",
                session_id
            )));
        };
        rec.permission_policy = policy.to_string();
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;
        Ok(Self::serialize_session(&rec, None, None))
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
            for (_, mut perm) in st.pending_permissions.drain() {
                if let Some(tx) = perm.tx.take() {
                    let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                }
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

    pub fn shutdown_all_blocking(&self) {
        if let Ok(mut live_g) = self.live.try_lock() {
            for (_, live) in live_g.drain() {
                live.conn.client.force_kill_blocking();
            }
        }
        if let Ok(mut pool_g) = self.pool.try_lock() {
            for (_, conn) in pool_g.drain() {
                conn.client.force_kill_blocking();
            }
        }
    }

    // ---- Batch 8: Run-scoped Supervisor, Graph AI Node Runners & Run Tracker ----

    fn extract_fenced_json_tag(markdown_text: &str, tag: &str) -> Option<Value> {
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

    pub async fn list_all_pending_permissions(&self) -> Vec<Value> {
        let lives: Vec<Arc<LiveSession>> = {
            let g = self.live.lock().await;
            g.values().cloned().collect()
        };
        let mut out = Vec::new();
        for live in lives {
            let st = live.state.lock().await;
            for entry in st.pending_permissions.values() {
                if let Ok(mut v) = serde_json::to_value(&entry.public) {
                    if let Some(m) = v.as_object_mut() {
                        m.insert("run_id".to_string(), json!(st.record.run_id));
                        m.insert("session_title".to_string(), json!(st.record.title));
                    }
                    out.push(v);
                }
            }
        }
        out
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
        _run_id: &str,
        _workflow_id: &str,
        _step_id: &str,
        prompt: &str,
        provider_id: Option<&str>,
        output_dir: &Path,
    ) -> Result<(Value, String), SupervisorError> {
        let _ = fs::create_dir_all(output_dir);
        let reply = self
            .run_one_shot_acp_prompt(provider_id, prompt, output_dir, 180)
            .await?;
        let outputs = Self::extract_fenced_json_tag(&reply, "wf_node_outputs")
            .unwrap_or_else(|| json!({ "summary": reply.chars().take(200).collect::<String>() }));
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

    pub async fn ensure_run_tracker_session(
        &self,
        run_id: &str,
        workflow_id: &str,
        provider_id: Option<&str>,
        permission_policy: &str,
        ai_view: Option<&Value>,
    ) -> Result<Value, SupervisorError> {
        let existing = store::list_supervisor_sessions_for_run(&self.data_dir, run_id, 50)
            .map_err(SupervisorError::internal)?
            .into_iter()
            .find(|r| r.step_id.as_deref() == Some(RUN_TRACKER_STEP_ID));
        if let Some(rec) = existing {
            return Ok(json!({
                "session": Self::serialize_session(&rec, None, None),
                "reused": true,
                "auto_track": self.is_run_auto_track(run_id),
            }));
        }
        let created = self
            .create_run_session(
                run_id,
                provider_id,
                Some(RUN_TRACKER_STEP_ID),
                "triage",
                permission_policy,
                Some(&format!(
                    "你现在是运行 `{}`（工作流 `{}`）的全流程 AI 监工（wf_tracker_action）。保持只读分析，不可绕过 L2 人工门。",
                    run_id, workflow_id
                )),
                ai_view,
                Some(&format!("Run Tracker · {}", run_id)),
            )
            .await?;
        let mut out = created;
        if let Some(m) = out.as_object_mut() {
            m.insert("reused".to_string(), json!(false));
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
        if !self.is_run_auto_track(run_id) {
            return;
        }
        let safe_view = PrivacyGate::from_data_dir(&self.data_dir).sanitize_json(&ai_view);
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn make_test_repo() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ade_sup_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(
            dir.join("registry").join("projects.json"),
            json!({
                "projects": [{ "id": "self", "name": "Self", "path": "${ORLO_ROOT}" }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            json!({
                "acp_providers": {
                    "mock-acp": {
                        "enabled": true,
                        "label": "Mock",
                        "command": "orlo",
                        "args": ["mock-acp"],
                        "multiplex": true,
                        "pass_mcp_servers": false,
                        "startup_timeout_sec": 10
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        dir
    }

    async fn wait_until<F, Fut>(timeout_ms: u64, mut f: F)
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        let effective_ms = if std::env::var_os("CI").is_some() {
            timeout_ms.max(20_000)
        } else {
            timeout_ms.max(10_000)
        };
        let deadline = Instant::now() + Duration::from_millis(effective_ms);
        while Instant::now() < deadline {
            if f().await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("condition timed out after {}ms", effective_ms);
    }

    #[tokio::test]
    async fn full_pure_rust_daily_thread_lifecycle_and_permission_boundaries() {
        let dir = make_test_repo();
        let (tx, _rx) = broadcast::channel(64);
        let mgr = SupervisorManager::new(dir.clone(), tx);

        // 1. Create thread with auto_safe_all against built-in Rust mock-acp (zero Python)
        let wt_dir = dir.join("wt_demo");
        fs::create_dir_all(&wt_dir).unwrap();
        let created = mgr
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                title: Some("Batch 5b Rust Thread".to_string()),
                project_id: Some("self".to_string()),
                worktree_path: Some(wt_dir.to_string_lossy().to_string()),
                permission_policy: Some("auto_safe_all".to_string()),
                supervision_mode: Some("dev".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();
        assert_eq!(created["session"]["is_live"], true);
        assert_eq!(created["session"]["agent_info"]["name"], "orlo-mock-acp-rust");

        // 2. Model switch via set_config_option
        let cfg = mgr.set_config_option(&sid, "model", "mock-deep").await.unwrap();
        let cur_model = cfg["config_options"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["id"] == "model")
            .unwrap()["currentValue"]
            .as_str()
            .unwrap();
        assert_eq!(cur_model, "mock-deep");

        // 3. Safe read auto-approves under auto_safe_all
        mgr.send_prompt(&sid, "please run safe_read", None, false)
            .await
            .unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "READY"
                && d["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["kind"] == "turn_end")
        })
        .await;
        let det1 = mgr.get_session_detail(&sid).await.unwrap();
        assert!(det1["events"].as_array().unwrap().iter().any(|e| {
            e["kind"] == "permission_decision" && e["payload"]["actor"] == "policy_auto_safe_all"
        }));

        // 4. Sensitive path (`runs/runtime.db`) MUST block for human approval even under auto_safe_all
        mgr.send_prompt(&sid, "read runs/runtime.db", None, false)
            .await
            .unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "WAITING_PERMISSION"
        })
        .await;
        let det_sens = mgr.get_session_detail(&sid).await.unwrap();
        let perm_sens = &det_sens["session"]["pending_permissions"][0];
        assert!(perm_sens["privacy_warning"].as_str().unwrap().contains("隐私门禁"));
        let req_id_1 = perm_sens["request_id"].as_str().unwrap().to_string();
        mgr.resolve_permission(&sid, &req_id_1, None, true)
            .await
            .unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "READY"
        })
        .await;

        // 5. Write/edit (`edit main.c`) MUST also block for human approval under auto_safe_all
        mgr.send_prompt(&sid, "please edit main.c", None, false)
            .await
            .unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "WAITING_PERMISSION"
        })
        .await;
        let det_edit = mgr.get_session_detail(&sid).await.unwrap();
        let req_id_2 = det_edit["session"]["pending_permissions"][0]["request_id"]
            .as_str()
            .unwrap()
            .to_string();
        mgr.resolve_permission(&sid, &req_id_2, Some("allow_once"), false)
            .await
            .unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "READY"
        })
        .await;

        // 6. Slow cancellable turn interrupts cleanly
        mgr.send_prompt(&sid, "slow_cancel task", None, false)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        mgr.cancel_turn(&sid).await.unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "READY"
                && d["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["kind"] == "turn_end" && e["payload"]["stop_reason"] == "cancelled")
        })
        .await;

        // 7. Rewind truncates events from seq >= 4
        let rewound = mgr.rewind_session(&sid, 4).await.unwrap();
        assert!(rewound["events"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["seq"].as_i64().unwrap() < 4));

        // 8. Close & offline resume preserves cwd and worktree_path + model
        mgr.close_session(&sid).await.unwrap();
        let resumed = mgr.resume_session(&sid).await.unwrap();
        assert_eq!(resumed["session"]["is_live"], true);
        assert_eq!(
            resumed["session"]["worktree_path"].as_str().unwrap(),
            norm_slash(&fs::canonicalize(&wt_dir).unwrap())
        );

        // 9. Verify PRAGMA user_version == 0 untouched
        let uv: i64 = rusqlite::Connection::open(dir.join("runs").join("runtime.db"))
            .unwrap()
            .query_row("PRAGMA user_version;", [], |r| r.get(0))
            .unwrap();
        assert_eq!(uv, 0);

        // 10. Rename & delete
        let renamed = mgr.rename_session(&sid, "Renamed Rust Thread").await.unwrap();
        assert_eq!(renamed["session"]["title"], "Renamed Rust Thread");
        let deleted = mgr.delete_session(&sid).await.unwrap();
        assert_eq!(deleted["ok"], true);
        assert!(mgr.get_session_detail(&sid).await.is_err());

        mgr.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn chat_attachment_validates_magic_and_confines_paths() {
        let dir = std::env::temp_dir().join(format!("ade_att_{}", uuid::Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let (tx, _) = broadcast::channel(16);
        let mgr = SupervisorManager::new(dir.clone(), tx);

        // Minimal valid PNG header
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89";
        let att = mgr
            .save_chat_attachment("../../evil shot.png", Some("application/octet-stream"), png)
            .unwrap();
        assert_eq!(att.mime_type, "image/png");
        assert_eq!(att.name, "evil_shot.png");
        assert!(att.url.starts_with("/api/attachments/"));
        let stored = att.url.rsplit('/').next().unwrap();
        let (resolved, mime) = mgr.resolve_chat_attachment(stored).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(fs::read(resolved).unwrap(), png);

        // Path traversal rejected
        assert!(mgr.resolve_chat_attachment("../runtime.db").is_err());
        assert!(mgr.resolve_chat_attachment("a/b.png").is_err());
        // Non-image payload rejected
        assert!(mgr.save_chat_attachment("note.txt", Some("text/plain"), b"hello").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn long_session_pagination_and_mid_session_acp_switch_handoff_context() {
        let dir = make_test_repo();
        // Register a second mock-like CLI provider so we can test genuine cross-provider switch
        let cli_script = dir.join("echo_cli.mjs");
        fs::write(
            &cli_script,
            r#"const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('echo-cli 1.0'); process.exit(0); }
let chunks = '';
process.stdin.on('data', d => chunks += d.toString());
process.stdin.on('end', () => {
  const input = chunks || args.join(' ');
  console.log('CLI_HANDOFF_OK chars=' + input.length + '\n' + input.slice(0, 2200));
});
"#,
        )
        .unwrap();
        fs::write(
            dir.join("registry").join("custom_providers.json"),
            json!({
                "acp_providers": {
                    "echo-cli": {
                        "label": "Echo CLI Handoff Target",
                        "transport": "cli",
                        "command": "node",
                        "args": [cli_script.to_string_lossy().to_string()],
                        "prompt_mode": "stdin",
                        "output_format": "text",
                        "enabled": true,
                        "startup_timeout_sec": 10
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let (tx, _rx) = broadcast::channel(64);
        let mgr = SupervisorManager::new(dir.clone(), tx);

        let created = mgr
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                title: Some("Long Session & ACP Switch Test".to_string()),
                project_id: Some("self".to_string()),
                permission_policy: Some("auto_safe_all".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();

        // 1. Seed 1,350 historical events (> 1,200 detail window) to stress long-session pagination
        store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "user_message",
            &json!({ "text": "INITIAL_GOAL_TOKEN_DEMO_PHASE1: audit config schema" }),
        )
        .unwrap();
        for i in 1..=674 {
            store::append_supervisor_event(
                &dir,
                &sid,
                None,
                None,
                "user_message",
                &json!({ "text": format!("long-turn-user-{} checking reg 0x{:02X}", i, i % 256) }),
            )
            .unwrap();
            store::append_supervisor_event(
                &dir,
                &sid,
                None,
                None,
                "assistant_message",
                &json!({ "text": format!("long-turn-assistant-{} confirmed status ok", i) }),
            )
            .unwrap();
        }
        // Final turn includes both a recent fact and a secret token (must be redacted by PrivacyGate on handoff!)
        store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "user_message",
            &json!({ "text": "LATEST_FACT_BAUD_921600 with secret api_key=sk-supersecret1234567890" }),
        )
        .unwrap();
        store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "assistant_message",
            &json!({ "text": "Confirmed LATEST_FACT_BAUD_921600 ready for handoff." }),
        )
        .unwrap();

        // 2. Verify get_session_detail returns the LATEST tail (never dropping newest turns!) + has_more_earlier
        let det = mgr.get_session_detail(&sid).await.unwrap();
        let evs = det["events"].as_array().unwrap();
        let total = det["total_events"].as_u64().unwrap();
        assert!(total > 1300, "Expected >1300 total events, got {}", total);
        assert_eq!(det["has_more_earlier"], true);
        assert_eq!(evs.len(), 1200);
        let last_txt = evs.last().unwrap()["payload"]["text"].as_str().unwrap_or("");
        assert!(
            last_txt.contains("LATEST_FACT_BAUD_921600"),
            "Detail tail MUST include newest turn, got: {}",
            last_txt
        );

        // 3. Verify earlier pagination walks all the way back to seq=1 without gaps
        let first_seq_in_tail = evs.first().unwrap()["seq"].as_i64().unwrap();
        let page1 = mgr.list_earlier_events(&sid, first_seq_in_tail, 300).unwrap();
        let p1_evs = page1["events"].as_array().unwrap();
        assert!(!p1_evs.is_empty());
        assert!(p1_evs.last().unwrap()["seq"].as_i64().unwrap() < first_seq_in_tail);
        assert!(p1_evs.iter().any(|e| {
            e["payload"]["text"]
                .as_str()
                .unwrap_or("")
                .contains("INITIAL_GOAL_TOKEN_DEMO_PHASE1")
        }));

        // 4. Mid-session IN-PLACE switch: mock-acp -> echo-cli (keeping SAME session_id!)
        let switched = mgr.switch_provider(&sid, "echo-cli").await.unwrap();
        assert_eq!(switched["session"]["session_id"], sid);
        assert_eq!(switched["session"]["provider_id"], "echo-cli");
        assert_eq!(switched["session"]["is_live"], true);
        assert!(switched["events"].as_array().unwrap().iter().any(|e| {
            e["kind"] == "provider_switched"
                && e["payload"]["from_provider"] == "mock-acp"
                && e["payload"]["to_provider"] == "echo-cli"
                && e["payload"]["handoff_chars"].as_u64().unwrap_or(0) > 100
        }));

        // Send a prompt to echo-cli and verify what context it ACTUALLY received!
        mgr.send_prompt(&sid, "continue from handoff", None, false)
            .await
            .unwrap();
        wait_until(6000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "READY"
                && d["events"].as_array().unwrap().iter().any(|e| {
                    e["kind"] == "assistant_message"
                        && e["payload"]["text"]
                            .as_str()
                            .unwrap_or("")
                            .contains("CLI_HANDOFF_OK")
                })
        })
        .await;
        let det_cli = mgr.get_session_detail(&sid).await.unwrap();
        let cli_reply = det_cli["events"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|e| e["kind"] == "assistant_message")
            .unwrap()["payload"]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            cli_reply.contains("由 `mock-acp` 切换至 `echo-cli`"),
            "Expected handoff header in CLI reply, got: {}",
            cli_reply
        );
        // Must contain redacted secret (not raw sk-supersecret...)
        assert!(
            !cli_reply.contains("sk-supersecret1234567890"),
            "PrivacyGate failed to redact API key in handoff transcript!"
        );

        // 5. Switch BACK: echo-cli -> mock-acp and verify echo_context receives recent turns cleanly
        let switched_back = mgr.switch_provider(&sid, "mock-acp").await.unwrap();
        assert_eq!(switched_back["session"]["provider_id"], "mock-acp");
        mgr.send_prompt(&sid, "echo_context verify back", None, false)
            .await
            .unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "READY"
                && d["events"].as_array().unwrap().iter().any(|e| {
                    e["kind"] == "assistant_message"
                        && e["payload"]["text"]
                            .as_str()
                            .unwrap_or("")
                            .contains("[CTX_ECHO")
                })
        })
        .await;
        let det_back = mgr.get_session_detail(&sid).await.unwrap();
        let echo_reply = det_back["events"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|e| e["kind"] == "assistant_message")
            .unwrap()["payload"]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            echo_reply.contains("由 `echo-cli` 切换至 `mock-acp`"),
            "Missing back-switch header: {}",
            echo_reply
        );
        assert!(
            echo_reply.contains("历史上下文"),
            "Missing handoff transcript block: {}",
            echo_reply
        );

        mgr.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn permission_policy_matrix_and_anti_storm_circuit_breaker() {
        let dir = make_test_repo();
        let (tx, _rx) = broadcast::channel(64);
        let mgr = SupervisorManager::new(dir.clone(), tx);

        // 1. Create thread under `auto_safe_all` (read-only auto approve)
        let created = mgr
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                title: Some("Permission & Anti-Storm Test".to_string()),
                project_id: Some("self".to_string()),
                permission_policy: Some("auto_safe_all".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();

        // 1a. Generic kind="other" with read_file title MUST infer kind="read" and auto-approve (prevents false spam!)
        mgr.send_prompt(&sid, "run other_read", None, false).await.unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "READY"
                && d["events"].as_array().unwrap().iter().any(|e| {
                    e["kind"] == "permission_decision"
                        && e["payload"]["tool_title"] == "read_file Cargo.toml"
                        && e["payload"]["actor"] == "policy_auto_safe_all"
                })
        })
        .await;

        // 2. Switch policy to `auto_workspace_edit`:
        //    - workspace `edit main.c` MUST auto-approve
        //    - `exec_cmd` (terminal command) MUST STILL intercept for human approval
        //    - sensitive `runs/runtime.db` MUST STILL intercept with privacy_warning
        mgr.update_permission_policy(&sid, "auto_workspace_edit").await.unwrap();
        mgr.send_prompt(&sid, "please edit main.c", None, false).await.unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "READY"
                && d["events"].as_array().unwrap().iter().any(|e| {
                    e["kind"] == "permission_decision"
                        && e["payload"]["tool_title"] == "edit main.c"
                        && e["payload"]["actor"] == "policy_auto_workspace_edit"
                })
        })
        .await;

        // `exec_cmd` MUST block even under auto_workspace_edit
        mgr.send_prompt(&sid, "run exec_cmd", None, false).await.unwrap();
        wait_until(4000, || async {
            mgr.get_session_detail(&sid).await.unwrap()["session"]["status"] == "WAITING_PERMISSION"
        })
        .await;
        let det_exec = mgr.get_session_detail(&sid).await.unwrap();
        let exec_req_id = det_exec["session"]["pending_permissions"][0]["request_id"]
            .as_str()
            .unwrap()
            .to_string();
        mgr.resolve_permission(&sid, &exec_req_id, Some("reject_once"), false)
            .await
            .unwrap();
        wait_until(4000, || async {
            mgr.get_session_detail(&sid).await.unwrap()["session"]["status"] == "READY"
        })
        .await;

        // 3. Anti-Storm Test A (Rejection Circuit Breaker):
        //    5 consecutive `run_build_cmd` execute calls in one turn (`perm_storm`).
        //    Human rejects attempts #1, #2, #3 -> attempts #4 and #5 MUST auto-reject via `storm_circuit_breaker`!
        mgr.send_prompt(&sid, "trigger perm_storm rejection test", None, false)
            .await
            .unwrap();
        for _ in 0..3 {
            wait_until(4000, || async {
                let d = mgr.get_session_detail(&sid).await.unwrap();
                d["session"]["status"] == "WAITING_PERMISSION"
                    && !d["session"]["pending_permissions"].as_array().unwrap().is_empty()
            })
            .await;
            let d = mgr.get_session_detail(&sid).await.unwrap();
            let rid = d["session"]["pending_permissions"][0]["request_id"]
                .as_str()
                .unwrap()
                .to_string();
            mgr.resolve_permission(&sid, &rid, Some("reject_once"), false)
                .await
                .unwrap();
        }
        // Turn MUST finish READY on its own without blocking for attempts #4 and #5!
        wait_until(4000, || async {
            mgr.get_session_detail(&sid).await.unwrap()["session"]["status"] == "READY"
        })
        .await;
        let det_storm_a = mgr.get_session_detail(&sid).await.unwrap();
        let breaker_hits = det_storm_a["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| {
                e["kind"] == "permission_decision"
                    && e["payload"]["actor"] == "storm_circuit_breaker"
            })
            .count();
        assert_eq!(
            breaker_hits, 2,
            "Expected attempts #4 and #5 to trip storm_circuit_breaker, got {}",
            breaker_hits
        );

        // 4. Anti-Storm Test B (`allow_always` session cache):
        //    5 consecutive `run_build_cmd` execute calls (`perm_storm`).
        //    Human clicks `allow_always` ONCE on attempt #1 -> attempts #2..#5 auto-approve with ZERO popups!
        mgr.send_prompt(&sid, "trigger perm_storm allow_always test", None, false)
            .await
            .unwrap();
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "WAITING_PERMISSION"
                && !d["session"]["pending_permissions"].as_array().unwrap().is_empty()
        })
        .await;
        let d_allow = mgr.get_session_detail(&sid).await.unwrap();
        let rid_allow = d_allow["session"]["pending_permissions"][0]["request_id"]
            .as_str()
            .unwrap()
            .to_string();
        mgr.resolve_permission(&sid, &rid_allow, Some("allow_always"), false)
            .await
            .unwrap();
        wait_until(4000, || async {
            mgr.get_session_detail(&sid).await.unwrap()["session"]["status"] == "READY"
        })
        .await;
        let det_storm_b = mgr.get_session_detail(&sid).await.unwrap();
        let allow_always_hits = det_storm_b["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| {
                e["kind"] == "permission_decision"
                    && e["payload"]["actor"] == "session_allow_always"
            })
            .count();
        assert_eq!(
            allow_always_hits, 4,
            "Expected attempts #2..#5 to auto-approve via session_allow_always, got {}",
            allow_always_hits
        );

        // 5. Verify offline policy update persists cleanly
        mgr.close_session(&sid).await.unwrap();
        let off_pol = mgr.update_permission_policy(&sid, "ask_all").await.unwrap();
        assert_eq!(off_pol["permission_policy"], "ask_all");

        mgr.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn workspace_snapshot_skips_private_dirs_and_respects_budget() {
        let dir = make_test_repo();
        let _ = fs::create_dir_all(dir.join(".git"));
        let _ = fs::write(dir.join(".git").join("HEAD"), "ref: refs/heads/feat/test-snap\n");
        let _ = fs::create_dir_all(dir.join("runs").join("secret_run"));
        let _ = fs::create_dir_all(dir.join("node_modules").join("huge_pkg"));
        let _ = fs::create_dir_all(dir.join("crates").join("orlo-core"));
        let _ = fs::write(dir.join(".env"), "SECRET_KEY=topsecret\n");
        let _ = fs::write(dir.join("Cargo.toml"), "[workspace]\nmembers = [\"crates/orlo-core\"]\n");
        let _ = fs::write(
            dir.join("package.json"),
            r#"{"name":"demo","scripts":{"dev":"vite","build":"vite build"}}"#,
        );

        let snap = build_workspace_snapshot(&dir);
        assert!(snap.contains("[工作区启动快照]"), "snapshot: {}", snap);
        assert!(snap.contains("feat/test-snap"), "branch missing: {}", snap);
        assert!(snap.contains("Rust Workspace"), "cargo missing: {}", snap);
        assert!(snap.contains("npm scripts:["), "npm scripts missing: {}", snap);
        assert!(snap.contains("crates/"), "crates dir missing: {}", snap);
        assert!(!snap.contains("runs/"), "runs must be ignored: {}", snap);
        assert!(!snap.contains("node_modules"), "node_modules must be ignored: {}", snap);
        assert!(!snap.contains(".env"), ".env must be ignored: {}", snap);
        assert!(
            snap.chars().count() <= WORKSPACE_SNAPSHOT_MAX_CHARS,
            "snapshot exceeded budget: {} chars",
            snap.chars().count()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn handoff_context_coalesces_repeated_tool_calls() {
        let dir = make_test_repo();
        let (tx, _rx) = broadcast::channel(64);
        let mgr = SupervisorManager::new(dir.clone(), tx);

        let created = mgr
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                title: Some("Coalesce Handoff Test".to_string()),
                project_id: Some("self".to_string()),
                permission_policy: Some("auto_safe_all".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();

        let _ = store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "user_message",
            &json!({ "text": "核对 Config.h 宏定义" }),
        );
        for i in 0..20 {
            let _ = store::append_supervisor_event(
                &dir,
                &sid,
                None,
                None,
                "tool_call",
                &json!({
                    "tool_call_id": format!("tc_r_{}", i),
                    "title": "read_file",
                    "kind": "read",
                    "raw_input": { "path": "User/inc/Config.h" }
                }),
            );
        }
        for i in 0..5 {
            let _ = store::append_supervisor_event(
                &dir,
                &sid,
                None,
                None,
                "tool_call",
                &json!({
                    "tool_call_id": format!("tc_e_{}", i),
                    "title": "edit_file",
                    "kind": "edit",
                    "raw_input": { "path": "User/src/main.c" }
                }),
            );
        }
        let _ = store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "assistant_message",
            &json!({ "text": "已确认 CFG_C6800_MACHINE=1" }),
        );

        let rec = store::get_supervisor_session(&dir, &sid).unwrap().unwrap();
        let (preamble, turns, _omitted, _chars) =
            mgr.build_handoff_context_preamble(&rec, &dir, Some("mock-acp"));
        assert_eq!(turns, 1);
        assert!(
            preamble.contains("【工具汇总】读取 inc/Config.h×20、修改 src/main.c×5"),
            "Expected coalesced tool summary, got:\n{}",
            preamble
        );
        assert!(
            preamble.lines().count() <= 12,
            "Expected compact coalesced transcript, got {} lines:\n{}",
            preamble.lines().count(),
            preamble
        );

        mgr.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn fs_read_text_file_dedup_cache_and_invalidation() {
        let dir = make_test_repo();
        let sample = dir.join("sample_large.c");
        let original = (1..=16)
            .map(|i| format!("int line_{:02} = {}; // sample register config line", i, i * 10))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(original.len() >= READ_DEDUP_MIN_BYTES && original.len() < 1100);
        fs::write(&sample, &original).unwrap();

        let (tx, _rx) = broadcast::channel(64);
        let mgr = SupervisorManager::new(dir.clone(), tx);
        let created = mgr
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                title: Some("Read Dedup Test".to_string()),
                project_id: Some("self".to_string()),
                permission_policy: Some("auto_workspace_edit".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();
        let live = mgr.live.lock().await.get(&sid).cloned().unwrap();
        let acp_sid = live
            .state
            .lock()
            .await
            .record
            .acp_session_id
            .clone()
            .unwrap();

        // 1st read -> returns full file contents
        let r1 = mgr
            .handle_pooled_request(
                Arc::clone(&live.conn),
                "fs/read_text_file".to_string(),
                json!({ "sessionId": acp_sid, "path": "sample_large.c" }),
            )
            .await
            .unwrap();
        assert_eq!(r1["content"].as_str().unwrap(), original);

        // 2nd identical read -> returns compact dedup stub
        let r2 = mgr
            .handle_pooled_request(
                Arc::clone(&live.conn),
                "fs/read_text_file".to_string(),
                json!({ "sessionId": acp_sid, "path": "sample_large.c" }),
            )
            .await
            .unwrap();
        let c2 = r2["content"].as_str().unwrap();
        assert!(
            c2.contains("[未变更跳过重传]") && c2.contains("第 1 次命中去重缓存"),
            "Expected dedup stub on 2nd read, got: {}",
            c2
        );

        // Ranged read with different line/limit -> MUST NOT hit full-file cache
        let r_slice = mgr
            .handle_pooled_request(
                Arc::clone(&live.conn),
                "fs/read_text_file".to_string(),
                json!({ "sessionId": acp_sid, "path": "sample_large.c", "line": 1, "limit": 2 }),
            )
            .await
            .unwrap();
        assert!(r_slice["content"].as_str().unwrap().contains("int line_01 = 10;"));

        // Write via fs/write_text_file -> invalidates cache for sample_large.c
        let updated = format!("{}\nint line_17 = 170;\n", original);
        mgr.handle_pooled_request(
            Arc::clone(&live.conn),
            "fs/write_text_file".to_string(),
            json!({ "sessionId": acp_sid, "path": "sample_large.c", "content": updated }),
        )
        .await
        .unwrap();

        // 3rd read after write -> returns full updated contents
        let r3 = mgr
            .handle_pooled_request(
                Arc::clone(&live.conn),
                "fs/read_text_file".to_string(),
                json!({ "sessionId": acp_sid, "path": "sample_large.c" }),
            )
            .await
            .unwrap();
        assert_eq!(r3["content"].as_str().unwrap(), updated);

        mgr.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn no_project_thread_omits_app_workspace_snapshot() {
        let dir = make_test_repo();
        let (tx, _rx) = broadcast::channel(64);
        let mgr = SupervisorManager::new(dir.clone(), tx);

        let created = mgr
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                title: Some("General Chat".to_string()),
                project_id: None,
                cwd: None,
                permission_policy: Some("auto_safe_all".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();
        assert!(created["session"]["project_id"].is_null());

        let live = mgr.live.lock().await.get(&sid).cloned().unwrap();
        let preamble = live.state.lock().await.context_preamble.clone();
        assert!(
            preamble.contains("无项目自由对话模式"),
            "Expected no-project mode preamble, got: {}",
            preamble
        );
        assert!(
            !preamble.contains("[工作区启动快照]"),
            "No-project thread must NOT inject app data_dir snapshot: {}",
            preamble
        );

        mgr.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_mcp_tools_permission_classification_and_privacy_guard() {
        let cwd = "C:/demo/workspace";

        // 1. orlo_batch_search & orlo_batch_read inside workspace -> auto-approved under auto_safe_all
        let (safe_read, warn_read) = assess_permission_privacy_with_cwd(
            "mcp__orlo-runtime__orlo_batch_read",
            &json!({ "files": [{ "path": "src/main.rs" }] }),
            cwd,
        );
        assert!(safe_read && warn_read.is_none());
        assert_eq!(
            infer_effective_tool_kind("other", "mcp__orlo-runtime__orlo_batch_read"),
            "read"
        );
        assert_eq!(
            should_auto_approve("auto_safe_all", safe_read, "read", warn_read.as_deref()),
            Some("policy_auto_safe_all")
        );

        // 2. orlo_batch_read targeting runs/runtime.db or outside cwd MUST raise privacy/escape warning!
        let (safe_sens, warn_sens) = assess_permission_privacy_with_cwd(
            "mcp__orlo-runtime__orlo_batch_read",
            &json!({ "files": [{ "path": "runs/runtime.db" }] }),
            cwd,
        );
        assert!(!safe_sens && warn_sens.is_some());
        assert_eq!(
            should_auto_approve("auto_workspace_edit", safe_sens, "read", warn_sens.as_deref()),
            None
        );

        let (safe_esc, warn_esc) = assess_permission_privacy_with_cwd(
            "mcp__orlo-runtime__orlo_batch_edit",
            &json!({ "edits": [{ "path": "../outside.txt", "hunks": [] }] }),
            cwd,
        );
        assert!(!safe_esc && warn_esc.is_some());

        // 3. orlo_batch_edit inside workspace -> blocked under auto_safe_all, auto-approved under auto_workspace_edit
        let (safe_ed, warn_ed) = assess_permission_privacy_with_cwd(
            "mcp__orlo-runtime__orlo_batch_edit",
            &json!({ "edits": [{ "path": "src/main.rs", "hunks": [] }] }),
            cwd,
        );
        assert!(!safe_ed && warn_ed.is_none());
        assert_eq!(
            infer_effective_tool_kind("other", "mcp__orlo-runtime__orlo_batch_edit"),
            "edit"
        );
        assert_eq!(should_auto_approve("auto_safe_all", safe_ed, "edit", None), None);
        assert_eq!(
            should_auto_approve("auto_workspace_edit", safe_ed, "edit", None),
            Some("policy_auto_workspace_edit")
        );

        // 4. orlo_run_checks -> execute -> MUST NOT auto-approve even under auto_workspace_edit
        assert_eq!(
            infer_effective_tool_kind("other", "mcp__orlo-runtime__orlo_run_checks"),
            "execute"
        );
        assert_eq!(
            should_auto_approve("auto_workspace_edit", false, "execute", None),
            None
        );

        // 5. auto_all ("完全放行") auto-approves execute & non-sensitive out-of-cwd,
        //    but STILL intercepts Privacy Gate (`runs/runtime.db`)!
        let (_, out_warn_all) = assess_permission_privacy_for_policy(
            "read_file",
            &json!({ "path": "C:/other/notes.md" }),
            cwd,
            "auto_all",
        );
        assert!(out_warn_all.is_none());
        assert_eq!(
            should_auto_approve("auto_all", false, "execute", out_warn_all.as_deref()),
            Some("policy_auto_all")
        );

        let (_, priv_warn_all) = assess_permission_privacy_for_policy(
            "read_file",
            &json!({ "path": "runs/runtime.db" }),
            cwd,
            "auto_all",
        );
        assert!(priv_warn_all.is_some());
        assert_eq!(
            should_auto_approve("auto_all", false, "read", priv_warn_all.as_deref()),
            None
        );
    }

    #[test]
    fn merge_acp_usage_extracts_camel_case_nested_and_cumulative_cache_hit_rate() {
        let mut map = serde_json::Map::new();
        // Turn 1: Gemini/ACP camelCase (cachedReadTokens included in inputTokens)
        assert!(merge_acp_usage(
            &mut map,
            &json!({
                "inputTokens": 10000,
                "cachedReadTokens": 8500,
                "outputTokens": 500,
                "totalTokens": 10500
            }),
            true
        ));
        assert_eq!(map["cache_hit_pct"], json!(85.0));
        assert_eq!(map["last_turn_cache_hit_pct"], json!(85.0));

        // Turn 2: cumulative 20000 input, 18000 cached -> 90.0% cumulative, 95.0% last turn
        assert!(merge_acp_usage(
            &mut map,
            &json!({
                "inputTokens": 10000,
                "cachedReadTokens": 9500,
                "outputTokens": 400,
                "totalTokens": 10400
            }),
            true
        ));
        assert_eq!(map["cum_input_tokens"], json!(20000));
        assert_eq!(map["cum_cache_read_tokens"], json!(18000));
        assert_eq!(map["cache_hit_pct"], json!(90.0));
        assert_eq!(map["last_turn_cache_hit_pct"], json!(95.0));

        // Anthropic additive shape (input_tokens excludes cache_read_input_tokens)
        let mut anth = serde_json::Map::new();
        assert!(merge_acp_usage(
            &mut anth,
            &json!({
                "input_tokens": 500,
                "cache_read_input_tokens": 9000,
                "cache_creation_input_tokens": 500
            }),
            true
        ));
        assert_eq!(anth["cache_hit_pct"], json!(90.0));

        // OpenAI nested prompt_tokens_details shape
        let mut oai = serde_json::Map::new();
        assert!(merge_acp_usage(
            &mut oai,
            &json!({
                "prompt_tokens": 4000,
                "prompt_tokens_details": { "cached_tokens": 3000 }
            }),
            false
        ));
        assert_eq!(oai["cache_hit_pct"], json!(75.0));
    }

    #[test]
    fn enrich_dsh_projcache_extracts_cumulative_and_last_turn_cache_hit_rate() {
        assert!(is_safe_session_filename("d397a405-4ef1-4b0f-b676-525b30e1bf0e"));
        assert!(!is_safe_session_filename("../escape"));
        assert!(!is_safe_session_filename("a/b"));
        assert!(!is_safe_session_filename(""));

        let tmp = std::env::temp_dir().join(format!(
            "ade_dsh_projcache_{}.json",
            uuid::Uuid::new_v4().simple()
        ));
        let fixture = json!({
            "version": 1,
            "record": {
                "rows": {
                    "tokenUsage": {
                        "ver": 2,
                        "seq": 619,
                        "val": {
                            "totals": {
                                "uncachedInputTokens": 159678,
                                "outputTokens": 60406,
                                "cacheReadTokens": 11383808,
                                "cacheWriteTokens": 0
                            },
                            "last": {
                                "turn": 2,
                                "step": 77,
                                "buckets": {
                                    "uncachedInputTokens": 1061,
                                    "outputTokens": 1599,
                                    "cacheReadTokens": 316928,
                                    "cacheWriteTokens": 0
                                }
                            }
                        }
                    }
                }
            }
        });
        fs::write(&tmp, fixture.to_string()).unwrap();

        let mut usage = serde_json::Map::new();
        usage.insert("used".to_string(), json!(176995));
        usage.insert("size".to_string(), json!(1000000));

        assert!(enrich_dsh_projcache_usage_from_path(&mut usage, &tmp));
        // Context occupancy preserved
        assert_eq!(usage["used"], json!(176995));
        assert_eq!(usage["size"], json!(1000000));
        // Cumulative: 11383808 / (159678 + 11383808) = 98.6%
        assert_eq!(usage["uncached_input_tokens"], json!(159678));
        assert_eq!(usage["cum_cache_read_tokens"], json!(11383808));
        assert_eq!(usage["cum_input_tokens"], json!(11543486));
        assert_eq!(usage["cum_output_tokens"], json!(60406));
        assert_eq!(usage["cache_hit_pct"], json!(98.6));
        // Last step: 316928 / (1061 + 316928) = 99.7%
        assert_eq!(usage["last_turn_cache_hit_pct"], json!(99.7));

        // Same seq -> idempotent no-op (avoids redundant SQLite writes & SSE pushes)
        assert!(!enrich_dsh_projcache_usage_from_path(&mut usage, &tmp));

        let _ = fs::remove_file(&tmp);
    }

    #[tokio::test]
    async fn cancel_turn_settles_autonomous_round_immediately() {
        let dir = make_test_repo();
        let (tx, _) = broadcast::channel(32);
        let mgr = SupervisorManager::new(dir.clone(), tx);

        let created = mgr
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                title: Some("Auto Round Cancel Test".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();

        // Simulate an autonomous background round where no `session/prompt` is in flight:
        // cancel_turn must immediately settle (`settled=true`, `status=READY`) and emit `turn_end`.
        let cancelled = mgr.cancel_turn_with_options(&sid, false).await.unwrap();
        assert_eq!(cancelled["settled"], json!(true));
        assert_eq!(cancelled["cancelled_autonomous"], json!(true));
        assert_eq!(cancelled["status"], json!("READY"));

        let detail = mgr.get_session_detail(&sid).await.unwrap();
        let evs = detail["events"].as_array().unwrap();
        assert!(
            evs.iter().any(|e| {
                e["kind"] == "turn_end" && e["payload"]["stop_reason"] == "cancelled"
            }),
            "expected turn_end(cancelled) event, got: {:?}",
            evs
        );

        let _ = mgr.close_session(&sid).await;
        let _ = fs::remove_dir_all(&dir);
    }
}
