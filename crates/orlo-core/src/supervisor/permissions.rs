//! Supervisor permission policies, PrivacyGate path/content guards, and Chinese semantic purpose synthesis.

#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::acp::{
    load_providers, AcpClient, AcpError, ExitHandler, NotificationHandler, RequestHandler,
    ResolvedAcpProvider,
};
#[allow(unused_imports)]
use crate::paths::norm_slash;
#[allow(unused_imports)]
use crate::privacy::PrivacyGate;
#[allow(unused_imports)]
use crate::store::{self, now_iso_utc, SupervisorEventRow, SupervisorSessionRow};
#[allow(unused_imports)]
use regex::Regex;
#[allow(unused_imports)]
use serde::{Deserialize, Serialize};
#[allow(unused_imports)]
use serde_json::{json, Value};
#[allow(unused_imports)]
use std::collections::{HashMap, HashSet};
#[allow(unused_imports)]
use std::fs;
#[allow(unused_imports)]
use std::path::{Path, PathBuf};
#[allow(unused_imports)]
use std::sync::{Arc, OnceLock, Weak};
#[allow(unused_imports)]
use std::time::{Duration, Instant, UNIX_EPOCH};
#[allow(unused_imports)]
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
    "orlo_acp_status",
    "orlo_board_read",
    "orlo_batch_search",
    "orlo_batch_read",
    "orlo_browser_tabs",
    "orlo_browser_snapshot",
    "orlo_browser_console",
    "orlo_browser_network",
    "orlo_browser_screenshot",
    "orlo_desktop_windows",
    "orlo_desktop_snapshot",
    "orlo_desktop_read_text",
    "orlo_desktop_screenshot",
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
    "orlo_acp_status",
    "orlo_acp_steer",
    "orlo_board_spawn",
    "orlo_board_post",
    "orlo_board_read",
    "orlo_start",
    "orlo_resume_retry",
    "orlo_propose_evolution",
    "orlo_batch_search",
    "orlo_batch_read",
    "orlo_batch_edit",
    "orlo_run_checks",
    "orlo_code_exec",
    "orlo_theme",
    "orlo_bg_run",
    "orlo_bg_tasks",
    "orlo_browser_open",
    "orlo_browser_tabs",
    "orlo_browser_snapshot",
    "orlo_browser_act",
    "orlo_browser_eval",
    "orlo_browser_console",
    "orlo_browser_network",
    "orlo_browser_screenshot",
    "orlo_browser_viewport",
    "orlo_desktop_windows",
    "orlo_desktop_snapshot",
    "orlo_desktop_read_text",
    "orlo_desktop_act",
    "orlo_desktop_screenshot",
];

pub const SAFE_ACP_READ_KINDS: &[&str] = &["read", "search", "fetch"];

pub const SAFE_ACP_TRIAGE_KINDS: &[&str] = &["read", "search", "fetch", "think"];

pub const SAFE_ACP_EDIT_KINDS: &[&str] = &["edit", "write"];

/// Workflow MCP tools allowed under `triage` read-only mode:
/// strictly read-only inspection tools, L2 human-gated evolution proposals, and
/// sub-delegation calls (which themselves are forcibly narrowed to `triage`).
pub const TRIAGE_ALLOWED_WF_TOOLS: &[&str] = &[
    "orlo_list",
    "orlo_inspect",
    "orlo_query_knowledge",
    "orlo_list_proposals",
    "orlo_locks",
    "orlo_memory_search",
    "orlo_memory_list",
    "orlo_acp_catalog",
    "orlo_acp_status",
    "orlo_board_read",
    "orlo_board_post",
    "orlo_board_spawn",
    "orlo_batch_search",
    "orlo_batch_read",
    "orlo_browser_tabs",
    "orlo_browser_snapshot",
    "orlo_browser_console",
    "orlo_browser_network",
    "orlo_browser_screenshot",
    "orlo_desktop_windows",
    "orlo_desktop_snapshot",
    "orlo_desktop_read_text",
    "orlo_desktop_screenshot",
    "orlo_propose_evolution",
    "orlo_acp_delegate",
    "orlo_acp_fanout",
];

pub const VALID_PERMISSION_POLICIES: &[&str] = &[
    "ask_all",
    "auto_wf_read",
    "auto_safe_all",
    "auto_workspace_edit",
    "auto_all",
];

/// Caps `permission_policy` when `supervision_mode == "triage"` so read-only sessions
/// can never silently inherit or escalate to `auto_workspace_edit` or `auto_all`.
pub fn cap_permission_for_supervision_mode(supervision_mode: &str, policy: &str) -> String {
    if supervision_mode.trim().eq_ignore_ascii_case("triage")
        && matches!(policy, "auto_workspace_edit" | "auto_all")
    {
        return "auto_safe_all".to_string();
    }
    policy.to_string()
}

/// Fail-closed gate for `supervision_mode == "triage"`: only explicitly read-only
/// workflow tools and safe ACP read/search/fetch/think kinds are allowed; any file
/// write, edit, delete, move, command execution, or unclassified tool is denied.
pub fn is_triage_readonly_tool_allowed(
    tool_title: &str,
    tool_kind: &str,
    is_safe_wf_read: bool,
) -> bool {
    if let Some(wf_tool) = normalize_wf_tool_name(tool_title) {
        return TRIAGE_ALLOWED_WF_TOOLS.contains(&wf_tool);
    }
    if is_safe_wf_read {
        return true;
    }
    let kind_low = tool_kind.trim().to_ascii_lowercase();
    SAFE_ACP_TRIAGE_KINDS.contains(&kind_low.as_str())
}

fn is_worktree_boundary_char(c: char) -> bool {
    c == '/'
        || c == '\\'
        || c.is_whitespace()
        || matches!(
            c,
            '\'' | '"' | '`' | ';' | '|' | '&' | ')' | ']' | '}' | ','
        )
}

fn find_enclosing_quote_on_line(prefix: &str) -> Option<char> {
    let mut open_quote: Option<char> = None;
    for ch in prefix.chars() {
        if let Some(q) = open_quote {
            if ch == q {
                open_quote = None;
            }
        } else if ch == '"' || ch == '\'' {
            open_quote = Some(ch);
        }
    }
    open_quote
}

/// Returns `true` if `text` contains ANY `runs/` or `runs\` reference that is NOT a clean,
/// non-traversing `runs/worktrees` path.
///
/// Every occurrence of `runs[/\\]` is checked independently:
/// - Must be followed immediately by `worktrees` (case-insensitive) and a clean boundary
///   (so `runs/worktrees_evil/...`, `runs/logs/`, `runs/memory.db`, `runs/worktrees/a/runs/x`
///   all return `true`).
/// - Tracks enclosing quotes on the same line so Windows paths containing spaces inside quotes
///   (e.g. `"C:\Users\...\Orlo\runs\worktrees\my proj\..\secret"`) are scanned through
///   their closing quote.
/// - Splits the remaining path tail on `'/' | '\\'` and rejects any segment equal to `".."`
///   while still permitting separate git arguments like `diff main..HEAD`.
pub(crate) fn has_disallowed_runs_reference(text: &str) -> bool {
    static RUNS_DIR_RE: OnceLock<Regex> = OnceLock::new();
    let runs_re = RUNS_DIR_RE.get_or_init(|| {
        Regex::new(r#"(?i)(?:^|[\\/'"\s=:,(\[{`;&|])runs[\\/]"#).expect("valid runs dir regex")
    });

    for m in runs_re.find_iter(text) {
        let after_runs = &text[m.end()..];
        let starts_with_worktrees = after_runs
            .as_bytes()
            .get(..9)
            .map(|b| b.eq_ignore_ascii_case(b"worktrees"))
            .unwrap_or(false);
        if !starts_with_worktrees {
            return true;
        }
        let after_wt = &after_runs[9..];
        if let Some(next_ch) = after_wt.chars().next() {
            if !is_worktree_boundary_char(next_ch) {
                return true;
            }
        }

        // `m.as_str()` always ends with the 5 ASCII bytes `runs/` or `runs\`
        let runs_start = m.end() - 5;
        let line_start = text[..runs_start]
            .rfind(|c| c == '\n' || c == '\r')
            .map(|idx| idx + 1)
            .unwrap_or(0);
        let open_quote = find_enclosing_quote_on_line(&text[line_start..runs_start]);

        let mut cur_quote = open_quote;
        let mut normalized_tail = String::new();
        for ch in after_wt.chars() {
            if let Some(q) = cur_quote {
                if ch == '\n' || ch == '\r' {
                    break;
                }
                if ch == q {
                    cur_quote = None;
                } else {
                    normalized_tail.push(ch);
                }
            } else if ch == '"' || ch == '\'' {
                cur_quote = Some(ch);
            } else if ch.is_whitespace()
                || matches!(
                    ch,
                    ';' | '|' | '&' | ')' | ']' | '}' | ',' | '`' | '\n' | '\r'
                )
            {
                break;
            } else {
                normalized_tail.push(ch);
            }
        }

        if normalized_tail
            .split(|c| c == '/' || c == '\\')
            .any(|seg| seg.trim() == "..")
        {
            return true;
        }
    }
    false
}

pub(crate) fn is_sensitive_text(text: &str) -> bool {
    static SENSITIVE_FILE_RE: OnceLock<Regex> = OnceLock::new();
    let file_re = SENSITIVE_FILE_RE.get_or_init(|| {
        Regex::new(r#"(?i)(?:^|[\\/'"\s=:,(\[{`;&|$%])(?:runtime\.db\b|local\.overrides\.json\b|ORLO_API_TOKEN\b|ORLO_BROWSER_TOKEN\b|ORLO_DESKTOP_TOKEN\b)"#)
            .expect("valid sensitive file regex")
    });
    if file_re.is_match(text) {
        return true;
    }
    has_disallowed_runs_reference(text)
}

fn is_trusted_builtin_mcp_server_prefix(prefix: &str) -> bool {
    matches!(
        prefix.trim().to_ascii_lowercase().as_str(),
        "orlo-runtime"
            | "mcp__orlo-runtime"
            | "mcp_orlo-runtime"
            | "workflow-runtime"
            | "mcp__workflow-runtime"
            | "mcp_workflow-runtime"
            | "mcp"
    )
}

pub fn normalize_wf_tool_name(title: &str) -> Option<&'static str> {
    if title.contains("&&")
        || title.contains("||")
        || title.contains("$(")
        || title
            .chars()
            .any(|c| matches!(c, ';' | '|' | '`' | '>' | '<' | '\n' | '\r' | '#'))
    {
        return None;
    }
    let bare = extract_bare_mcp_tool_name(title).trim();
    if bare.is_empty() {
        return None;
    }
    let token = match bare.find(|c: char| c.is_whitespace() || c == '(') {
        Some(idx) => {
            let tail = bare[idx..].trim_start();
            if tail.is_empty() || tail.starts_with('(') {
                &bare[..idx]
            } else {
                // Reject space-separated shell arguments (e.g. `bash cat runs/runtime.db`)
                return None;
            }
        }
        None => bare,
    }
    .trim_matches(|c: char| matches!(c, '`' | '\'' | '"' | ',' | ';'));
    if token.is_empty() {
        return None;
    }
    let token_low = token.to_ascii_lowercase();
    for &name in ALL_WF_TOOLS {
        let legacy_wf = name.strip_prefix("orlo_").map(|rest| format!("wf_{}", rest));
        if token_low == name || legacy_wf.as_deref() == Some(token_low.as_str()) {
            return Some(name);
        }
        for sep in ["__", "/", ":", ".", "_"] {
            if let Some(prefix) = token_low
                .strip_suffix(name)
                .and_then(|rest| rest.strip_suffix(sep))
            {
                if is_trusted_builtin_mcp_server_prefix(prefix) {
                    return Some(name);
                }
            }
            if let Some(ref legacy) = legacy_wf {
                if let Some(prefix) = token_low
                    .strip_suffix(legacy.as_str())
                    .and_then(|rest| rest.strip_suffix(sep))
                {
                    if is_trusted_builtin_mcp_server_prefix(prefix) {
                        return Some(name);
                    }
                }
            }
        }
    }
    None
}

/// Infers effective tool kind when an ACP harness omits `kind`, passes generic `"other"`,
/// or tags MCP tool calls with generic `"execute"` (as real `agy-acp` / ACP harnesses do).
/// Built-in `orlo-runtime` (`wf_*`) tools are mapped deterministically first, and explicit
/// MCP read/edit tools (`"MCP Tool ..."` / `"mcp_..."`) are classified accurately without ever
/// downgrading real shell execution commands (`run_command`, `bash`, `pwsh`, `orlo_run_checks`, etc.).
pub fn infer_effective_tool_kind(raw_kind: &str, tool_title: &str) -> String {
    let k = raw_kind.trim().to_ascii_lowercase();
    let has_shell_meta = tool_title.contains("&&")
        || tool_title.contains("||")
        || tool_title.contains("$(")
        || tool_title
            .chars()
            .any(|c| matches!(c, ';' | '|' | '`' | '>' | '<' | '\n' | '\r'));
    // Never downgrade chained/piped/redirected shell commands from `execute`
    if k == "execute" && has_shell_meta {
        return "execute".to_string();
    }
    if let Some(wf_tool) = normalize_wf_tool_name(tool_title) {
        if SAFE_WF_READ_TOOLS.contains(&wf_tool) {
            return "read".to_string();
        }
        if matches!(
            wf_tool,
            "orlo_batch_edit"
                | "orlo_browser_open"
                | "orlo_browser_act"
                | "orlo_browser_viewport"
                | "orlo_desktop_act"
        ) {
            return "edit".to_string();
        }
        if matches!(
            wf_tool,
            "orlo_run_checks" | "orlo_code_exec" | "orlo_bg_run" | "orlo_browser_eval"
        ) {
            return "execute".to_string();
        }
    }
    let trimmed_title = tool_title.trim();
    let title_low = trimmed_title.to_ascii_lowercase();
    let after_verb = trimmed_title
        .split_once(char::is_whitespace)
        .and_then(|(head, rest)| {
            if matches!(
                head.to_ascii_lowercase().as_str(),
                "run" | "call" | "invoke" | "use"
            ) {
                let r = rest.trim();
                if !r.is_empty() {
                    return Some(r);
                }
            }
            None
        })
        .unwrap_or(trimmed_title);
    let after_verb_low = after_verb.to_ascii_lowercase();
    let is_explicit_mcp_title = title_low.starts_with("mcp tool ")
        || title_low.starts_with("mcp tool:")
        || after_verb_low.starts_with("mcp tool ")
        || after_verb_low.starts_with("mcp tool:")
        || after_verb_low.starts_with("mcp_")
        || after_verb_low.starts_with("mcp__");
    let allow_override = k.is_empty()
        || matches!(k.as_str(), "other" | "unknown" | "tool")
        || (k == "execute" && is_explicit_mcp_title);
    if !allow_override {
        return k;
    }
    let bare = extract_bare_mcp_tool_name(tool_title);
    let low = bare.to_ascii_lowercase();
    let first_tok = low
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("")
        .trim_matches(|c: char| matches!(c, '`' | '\'' | '"' | ',' | ';'));
    let tail_tok = first_tok
        .rsplit(|c: char| c == '/' || c == ':' || c == '.')
        .next()
        .unwrap_or(first_tok);
    let tail_tok = tail_tok
        .rsplit("__")
        .next()
        .unwrap_or(tail_tok);

    const DELETE_TOKENS: &[&str] = &["delete", "delete_file", "remove_file", "rm", "unlink"];
    if DELETE_TOKENS.contains(&tail_tok) {
        return "delete".to_string();
    }
    const MOVE_TOKENS: &[&str] = &["move_file", "rename_file", "mv"];
    if MOVE_TOKENS.contains(&tail_tok) {
        return "move".to_string();
    }
    const EXEC_TOKENS: &[&str] = &[
        "orlo_run_checks", "orlo_code_exec", "orlo_bg_run", "run_command", "run_checks", "fast_run_checks",
        "bash", "sh", "zsh", "shell", "terminal", "exec", "exec_cmd", "execute",
        "powershell", "pwsh", "cmd",
    ];
    if EXEC_TOKENS.contains(&tail_tok)
        || tail_tok.ends_with("_run_checks")
        || tail_tok.ends_with("_run_command")
        || tail_tok.ends_with("_exec")
        || tail_tok.ends_with("_shell")
        || tail_tok.ends_with("_bash")
    {
        return "execute".to_string();
    }
    const EDIT_TOKENS: &[&str] = &[
        "edit", "edit_file", "write", "write_file", "write_to_file",
        "replace_file_content", "multi_replace_file_content", "replace_file",
        "apply_patch", "apply_edits", "fast_apply_edits", "patch_file",
        "create_file", "orlo_batch_edit",
    ];
    if EDIT_TOKENS.contains(&tail_tok)
        || tail_tok.ends_with("_apply_edits")
        || tail_tok.ends_with("_edit_file")
        || tail_tok.ends_with("_write_file")
        || low.starts_with("edit ")
        || low.starts_with("write_file ")
    {
        return "edit".to_string();
    }
    const READ_TOKENS: &[&str] = &[
        "read", "read_file", "view_file", "view_file_outline", "view_code_item",
        "file_outline", "view_outline", "list_dir", "list_files", "ls",
        "find_by_name", "glob", "grep", "grep_search", "search", "search_files",
        "search_code", "batch_search", "fast_batch_search", "quick_outline",
        "fast_quick_outline", "read_slices", "fast_read_slices", "fetch",
        "read_url_content", "search_web", "web_search", "search_docs", "get_doc",
        "gemini_search_docs", "gemini_get_doc", "read_resource", "list_resources",
        "git_status", "git_diff", "git_log", "stat",
        "orlo_batch_search", "orlo_batch_read",
    ];
    if READ_TOKENS.contains(&tail_tok)
        || tail_tok.ends_with("_batch_search")
        || tail_tok.ends_with("_quick_outline")
        || tail_tok.ends_with("_read_slices")
        || tail_tok.ends_with("_search_docs")
        || tail_tok.ends_with("_get_doc")
        || tail_tok.ends_with("_read_file")
        || tail_tok.ends_with("_view_file")
        || tail_tok.ends_with("_list_dir")
        || tail_tok.ends_with("_grep_search")
        || tail_tok.ends_with("_find_by_name")
        || low.starts_with("read_file ")
        || low.starts_with("view_file ")
        || low.starts_with("grep ")
        || low.starts_with("git status")
        || low.starts_with("git diff")
        || low.starts_with("git log")
    {
        return "read".to_string();
    }
    if k.is_empty() {
        "other".to_string()
    } else {
        k
    }
}

/// Stable session-level signature for `allow_always` / `reject_always` caching and storm detection.
pub fn permission_approval_key(effective_kind: &str, tool_title: &str) -> String {
    let bare_low = extract_bare_mcp_tool_name(tool_title).to_ascii_lowercase();
    let head = bare_low
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("tool")
        .trim_matches(|c: char| matches!(c, '`' | '\'' | '"' | ',' | ';'));
    let head = if head.is_empty() { "tool" } else { head };
    format!("{}:{}", effective_kind.trim().to_ascii_lowercase(), head)
}

pub(super) fn extract_candidate_paths(raw_input: &Value) -> Vec<String> {
    const PATH_KEYS: &[&str] = &[
        "path",
        "file_path",
        "filePath",
        "target_file",
        "TargetFile",
        "file",
        "AbsolutePath",
        "Path",
        "cwd",
        "Cwd",
        "DirectoryPath",
        "SearchPath",
        "SearchDirectory",
        "dir",
        "directory",
        "old_path",
        "new_path",
    ];
    let mut paths = Vec::new();
    if let Some(obj) = raw_input.as_object() {
        for key in PATH_KEYS {
            if let Some(s) = obj.get(*key).and_then(|v| v.as_str()).map(str::trim) {
                if !s.is_empty() {
                    paths.push(s.to_string());
                }
            }
        }
        // String-or-object path arrays (`paths`, `files`)
        for list_key in ["paths", "files"] {
            if let Some(arr) = obj.get(list_key).and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        paths.push(s.to_string());
                    } else if let Some(sub) = item.as_object() {
                        for k in PATH_KEYS {
                            if let Some(s) = sub.get(*k).and_then(|v| v.as_str()).map(str::trim) {
                                if !s.is_empty() {
                                    paths.push(s.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        // Structured object arrays with nested path/cwd fields (never treat search query strings or shell strings as paths)
        for list_key in ["edits", "queries", "commands", "slices"] {
            if let Some(arr) = obj.get(list_key).and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(sub) = item.as_object() {
                        for k in PATH_KEYS {
                            if let Some(s) = sub.get(*k).and_then(|v| v.as_str()).map(str::trim) {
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

pub(super) fn extract_candidate_commands(raw_input: &Value) -> Vec<String> {
    const CMD_KEYS: &[&str] = &["CommandLine", "command", "cmd", "Command", "script", "Script"];
    let mut cmds = Vec::new();
    if let Some(obj) = raw_input.as_object() {
        let mut has_top_cmd = false;
        for key in CMD_KEYS {
            if let Some(s) = obj.get(*key).and_then(|v| v.as_str()).map(str::trim) {
                if !s.is_empty() {
                    has_top_cmd = true;
                    cmds.push(s.to_string());
                }
            }
        }
        if has_top_cmd {
            for arg_key in ["args", "arguments"] {
                if let Some(arr) = obj.get(arg_key).and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            cmds.push(s.to_string());
                        }
                    }
                }
            }
        }
        if let Some(arr) = obj.get("commands").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    cmds.push(s.to_string());
                } else if let Some(sub) = item.as_object() {
                    let mut has_sub_cmd = false;
                    for k in CMD_KEYS {
                        if let Some(s) = sub.get(*k).and_then(|v| v.as_str()).map(str::trim) {
                            if !s.is_empty() {
                                has_sub_cmd = true;
                                cmds.push(s.to_string());
                            }
                        }
                    }
                    if has_sub_cmd {
                        for arg_key in ["args", "arguments"] {
                            if let Some(args_arr) = sub.get(arg_key).and_then(|v| v.as_array()) {
                                for a in args_arr {
                                    if let Some(s) = a.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                                        cmds.push(s.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    cmds
}

pub(super) fn path_escapes_workspace(cwd: &str, candidate: &str) -> bool {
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
        Some(
            "orlo_batch_search"
                | "orlo_batch_read"
                | "orlo_batch_edit"
                | "orlo_run_checks"
                | "orlo_bg_run"
                | "orlo_code_exec"
                | "orlo_browser_eval"
        )
    );
    let candidate_paths = extract_candidate_paths(raw_input);
    let code_exec_hit = wf_tool_opt == Some("orlo_code_exec")
        && raw_input
            .get("code")
            .and_then(|v| v.as_str())
            .map(is_sensitive_text)
            .unwrap_or(false);
    let sensitive_hit = is_sensitive_text(tool_title)
        || code_exec_hit
        || match raw_input {
            Value::String(s) => is_sensitive_text(s),
            Value::Object(_) => {
                candidate_paths.iter().any(|p| is_sensitive_text(p))
                    || extract_candidate_commands(raw_input)
                        .iter()
                        .any(|c| is_sensitive_text(c))
            }
            _ => false,
        };
    if sensitive_hit {
        return (
            false,
            Some("隐私模式提醒：该操作试图访问本地敏感运行目录或配置文件（runs/、runtime.db、local.overrides.json），请核实后再决定。".to_string()),
        );
    }
    if let Some(wf_tool) = wf_tool_opt {
        if !is_workspace_wf_tool {
            // `orlo_browser_tabs` is only a safe read for `action=list` / `show`; `switch`/`close`/
            // `switch_space`/`hide` mutate the user's browser and must go through approval.
            if wf_tool == "orlo_browser_tabs" {
                let action = raw_input
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("list")
                    .trim()
                    .to_ascii_lowercase();
                return (action.is_empty() || action == "list" || action == "show", None);
            }
            if wf_tool == "orlo_desktop_windows" {
                let action = raw_input
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("list")
                    .trim()
                    .to_ascii_lowercase();
                return (action.is_empty() || action == "list" || action == "status", None);
            }
            if wf_tool == "orlo_desktop_act" {
                if let Some(kw) = crate::desktop_use::input_contains_high_risk_hint(raw_input) {
                    return (
                        false,
                        Some(format!(
                            "桌面高危操作提醒：该指令尝试执行敏感桌面动作（{}），请核实目标软件窗口与控件后再批准。",
                            kw
                        )),
                    );
                }
            }
            return (SAFE_WF_READ_TOOLS.contains(&wf_tool), None);
        }
    }
    if policy != "auto_all" {
        for cand in &candidate_paths {
            if path_escapes_workspace(cwd, cand) {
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

fn segment_looks_like_daemon_command(raw_cmd: &str) -> Option<&'static str> {
    for part in raw_cmd.split([';', '\n', '|']).flat_map(|s| s.split("&&")) {
        let mut seg = part.trim();
        if seg.is_empty() {
            continue;
        }
        // Strip leading env assignments (`FOO=bar cmd` / `$env:FOO='bar'`)
        loop {
            let trimmed = seg.trim_start();
            if let Some((head, rest)) = trimmed.split_once(char::is_whitespace) {
                if (head.contains('=') && !head.starts_with('-'))
                    || head.to_ascii_lowercase().starts_with("$env:")
                {
                    seg = rest.trim_start();
                    continue;
                }
            }
            seg = trimmed;
            break;
        }
        let low = seg.to_ascii_lowercase();
        if low.is_empty()
            || low.starts_with("git ")
            || low.starts_with("echo ")
            || low.starts_with("write-output ")
            || low.starts_with("rg ")
            || low.starts_with("grep ")
            || low.starts_with("select-string ")
            || low.starts_with("findstr ")
        {
            continue;
        }
        if low.contains(" --help") || low.ends_with(" -h") || low.contains(" --version") {
            continue;
        }
        if low == "start-job" || low.starts_with("start-job ") {
            return Some("PowerShell Start-Job");
        }
        if low.starts_with("nohup ") {
            return Some("nohup 后台进程");
        }
        if (low == "start-process" || low.starts_with("start-process "))
            && !low.contains("-wait")
        {
            return Some("未带 -Wait 的 Start-Process 常驻进程");
        }
        let normalized_ws = low.split_whitespace().collect::<Vec<_>>().join(" ");
        let first_bin = normalized_ws
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim_matches(|c| c == '"' || c == '\'' || c == '&');
        let bin_name = first_bin
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(first_bin)
            .strip_suffix(".exe")
            .unwrap_or_else(|| first_bin.rsplit(['/', '\\']).next().unwrap_or(first_bin));
        let rest_args = normalized_ws
            .split_once(' ')
            .map(|(_, r)| r)
            .unwrap_or("");
        if matches!(bin_name, "wf" | "orlo")
            && (rest_args == "serve" || rest_args.starts_with("serve "))
        {
            return Some("orlo/wf serve 常驻服务");
        }
        if matches!(bin_name, "uvicorn" | "gunicorn") {
            return Some("Python Web 常驻服务");
        }
        if matches!(bin_name, "python" | "python3" | "py")
            && rest_args.contains("-m http.server")
        {
            return Some("python -m http.server 常驻服务");
        }
        if bin_name == "cargo" && (rest_args == "watch" || rest_args.starts_with("watch ")) {
            return Some("cargo watch 常驻监听");
        }
        if matches!(bin_name, "npm" | "pnpm" | "yarn" | "bun")
            && (rest_args == "dev"
                || rest_args.starts_with("dev ")
                || rest_args == "run dev"
                || rest_args.starts_with("run dev ")
                || rest_args == "run tauri dev"
                || rest_args.starts_with("run tauri dev ")
                || rest_args == "tauri dev"
                || rest_args.starts_with("tauri dev "))
        {
            return Some("前端开发常驻服务 (dev server)");
        }
        if matches!(bin_name, "vite" | "tauri")
            && (rest_args == "dev" || rest_args.starts_with("dev "))
        {
            return Some("Vite/Tauri 开发常驻服务");
        }
    }
    None
}

/// Detects shell commands that explicitly spawn detached background daemons or long-running
/// dev servers and forces human confirmation even under `auto_all` ("完全放行").
///
/// Strictly non-invasive: never alters native agent tools or Orlo's own managed MCP tools
/// (`orlo_bg_run`, `orlo_bg_tasks`, etc.) and never pollutes `PrivacyGate` audit records.
pub fn assess_background_daemon_confirm_warning(
    tool_title: &str,
    tool_kind: &str,
    raw_input: &Value,
) -> Option<String> {
    if normalize_wf_tool_name(tool_title).is_some() {
        return None;
    }
    let kind_low = tool_kind.trim().to_ascii_lowercase();
    let bare_low = strip_tool_invocation_prefix(tool_title).to_ascii_lowercase();
    let cmds = extract_candidate_commands(raw_input);
    let is_shell_tool = matches!(kind_low.as_str(), "execute" | "command")
        || matches!(
            bare_low.as_str(),
            "run_command"
                | "bash"
                | "sh"
                | "powershell"
                | "pwsh"
                | "cmd"
                | "execute"
                | "terminal"
                | "command"
        )
        || !cmds.is_empty();
    if !is_shell_tool {
        return None;
    }

    if let Some(obj) = raw_input.as_object() {
        for flag in [
            "IsDaemon",
            "is_daemon",
            "run_in_background",
            "background",
            "detached",
        ] {
            if obj.get(flag).and_then(|v| v.as_bool()) == Some(true) {
                return Some(format!(
                    "后台常驻任务确认：该命令声明了 `{}=true`，将以常驻/后台方式运行。请确认后再放行（也可改由平台托管任务管理）。",
                    flag
                ));
            }
        }
        for key in ["WaitMsBeforeAsync", "wait_ms_before_async"] {
            if let Some(ms) = obj.get(key).and_then(|v| v.as_f64()) {
                if ms > 0.0 && ms <= 1000.0 {
                    return Some(format!(
                        "异步后台任务确认：该命令设置了极短同步等待（{}={}ms），会立即转入后台运行，请确认后再放行。",
                        key, ms as u64
                    ));
                }
            }
        }
    }

    for cmd in &cmds {
        if let Some(kind_lbl) = segment_looks_like_daemon_command(cmd) {
            return Some(format!(
                "后台常驻进程确认：检测到启动 {}，为避免产生失控常驻进程，请确认后再放行。",
                kind_lbl
            ));
        }
    }
    if cmds.is_empty() && kind_low == "execute" {
        if let Some(kind_lbl) = segment_looks_like_daemon_command(tool_title) {
            return Some(format!(
                "后台常驻进程确认：检测到启动 {}，为避免产生失控常驻进程，请确认后再放行。",
                kind_lbl
            ));
        }
    }
    None
}

/// Selects the best ACP permission option ID for auto-approval.
/// Prefers canonical `allow_once` / `allow_always` kinds, then falls back to generic
/// MCP approval kinds (`allow`, `approve`, `allow_session`) or `optionId` starting with
/// `allow` / `approve` (case-insensitive, excluding any `reject` / `deny` option).
pub fn select_allow_option_id(options: &[Value]) -> Option<String> {
    let opt_id_of = |o: &Value| -> Option<String> {
        o.get("optionId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    if let Some(id) = options.iter().find_map(|o| {
        let k = o
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if k == "allow_once" || k == "allow_always" {
            opt_id_of(o)
        } else {
            None
        }
    }) {
        return Some(id);
    }
    options.iter().find_map(|o| {
        let oid = opt_id_of(o)?;
        let k_low = o
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let id_low = oid.to_ascii_lowercase();
        if k_low.contains("reject")
            || k_low.contains("deny")
            || id_low.contains("reject")
            || id_low.contains("deny")
        {
            return None;
        }
        let kind_ok = matches!(k_low.as_str(), "allow" | "approve" | "allow_session");
        let id_ok = id_low.starts_with("allow") || id_low.starts_with("approve");
        if kind_ok || id_ok {
            Some(oid)
        } else {
            None
        }
    })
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

#[derive(Debug, Clone)]
pub(crate) struct PermissionPurposeInfo {
    pub purpose: String,
    pub purpose_source: String,
    pub action_category: String,
    pub target_preview: Option<String>,
    pub agent_rationale: Option<String>,
}

pub(super) fn extract_recent_rationale_snippet(raw: &str) -> Option<String> {
    let cleaned = if let Ok(re) = Regex::new(r"(?s)```.*?```") {
        re.replace_all(raw, " ").into_owned()
    } else {
        raw.to_string()
    };
    let mut lines: Vec<String> = Vec::new();
    for line in cleaned.lines() {
        let t = line
            .trim()
            .trim_start_matches(['#', '-', '*', '>', '•', ' '])
            .trim();
        if t.is_empty() {
            continue;
        }
        let low = t.to_ascii_lowercase();
        if low.starts_with("[rust-mock:")
            || low.contains("analyzing user request")
            || t.starts_with("WF_")
            || matches!(t, "好的" | "好的。" | "收到" | "明白" | "OK" | "ok")
        {
            continue;
        }
        lines.push(t.to_string());
    }
    if lines.is_empty() {
        return None;
    }
    let last = lines.last().cloned().unwrap_or_default();
    let candidate = if last.chars().count() < 12 && lines.len() >= 2 {
        format!("{} {}", lines[lines.len() - 2], last)
    } else {
        last
    };
    let single = candidate.split_whitespace().collect::<Vec<_>>().join(" ");
    if single.chars().count() < 6 {
        return None;
    }
    Some(truncate_clean(&single, 140))
}

pub(super) fn extract_tool_call_content_text(tc_param: &Value) -> Option<String> {
    let arr = tc_param.get("content").and_then(|v| v.as_array())?;
    let mut parts = Vec::new();
    for item in arr {
        if let Some(txt) = item
            .get("text")
            .and_then(|v| v.as_str())
            .or_else(|| {
                item.get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(|v| v.as_str())
            })
        {
            let t = txt.trim();
            if !t.is_empty() {
                parts.push(t.to_string());
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(truncate_clean(&parts.join(" "), 160))
    }
}

pub(super) fn extract_raw_input_str<'a>(obj: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| obj.get(*k).and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SubagentToolKind {
    Invoke,
    Define,
    Manage,
    SendMessage,
}

fn classify_subagent_tool(
    tool_title: &str,
    obj: Option<&serde_json::Map<String, Value>>,
) -> Option<SubagentToolKind> {
    let raw_low = tool_title.trim().to_ascii_lowercase();
    let bare_low = strip_tool_invocation_prefix(tool_title).to_ascii_lowercase();

    if bare_low == "invoke_subagent"
        || raw_low == "invoke subagent"
        || raw_low.ends_with(" invoke subagent")
        || bare_low == "dispatch_agent"
        || bare_low == "spawn_agent"
        || (matches!(bare_low.as_str(), "task" | "agent")
            && obj.is_some_and(|m| {
                m.contains_key("subagent_type")
                    || m.contains_key("TypeName")
                    || m.contains_key("type_name")
            }))
    {
        return Some(SubagentToolKind::Invoke);
    }
    if bare_low == "define_subagent" || raw_low == "define subagent" {
        return Some(SubagentToolKind::Define);
    }
    if bare_low == "manage_subagents" || raw_low == "manage subagents" {
        return Some(SubagentToolKind::Manage);
    }
    if bare_low == "send_message"
        && !raw_low.starts_with("mcp__")
        && obj.is_some_and(|m| m.contains_key("Recipient") || m.contains_key("recipient"))
    {
        return Some(SubagentToolKind::SendMessage);
    }
    None
}

fn format_subagent_who(obj: Option<&serde_json::Map<String, Value>>) -> Option<String> {
    let m = obj?;
    let role = extract_raw_input_str(m, &["Role", "role", "description"]);
    let type_name = extract_raw_input_str(m, &["TypeName", "type_name", "typeName", "subagent_type"]);
    let model = extract_raw_input_str(m, &["Model", "model"])
        .filter(|s| !s.eq_ignore_ascii_case("inherit"));

    let mut who = match (role, type_name) {
        (Some(r), Some(t)) if !r.eq_ignore_ascii_case(t) => format!("{} ({})", r, t),
        (Some(r), _) => r.to_string(),
        (None, Some(t)) => t.to_string(),
        (None, None) => String::new(),
    };

    if let Some(mod_name) = model {
        if who.is_empty() {
            who = mod_name.to_string();
        } else {
            who = format!("{} · {}", who, mod_name);
        }
    }

    if who.is_empty() {
        None
    } else {
        Some(who)
    }
}

fn format_manage_subagents_action(
    obj: Option<&serde_json::Map<String, Value>>,
    is_en: bool,
) -> String {
    let act = obj
        .and_then(|m| extract_raw_input_str(m, &["Action", "action"]))
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let ids_len = obj
        .and_then(|m| {
            m.get("ConversationIds")
                .or_else(|| m.get("conversation_ids"))
                .and_then(|v| v.as_array())
        })
        .map(|a| a.len())
        .unwrap_or(0);
    match act.as_str() {
        "list" => {
            if is_en {
                "List active subagents".to_string()
            } else {
                "查看运行中子智能体".to_string()
            }
        }
        "kill_all" => {
            if is_en {
                "Terminate all subagents".to_string()
            } else {
                "终止全部子智能体".to_string()
            }
        }
        "kill" => {
            if ids_len > 0 {
                if is_en {
                    format!("Terminate {} subagent(s)", ids_len)
                } else {
                    format!("终止 {} 个子智能体", ids_len)
                }
            } else if is_en {
                "Terminate subagent".to_string()
            } else {
                "终止指定子智能体".to_string()
            }
        }
        _ => {
            if is_en {
                "Manage subagents".to_string()
            } else {
                "管理子智能体".to_string()
            }
        }
    }
}

#[allow(dead_code)]
pub(super) fn extract_permission_target_preview(tool_title: &str, raw_input: &Value) -> Option<String> {
    extract_permission_target_preview_for_locale(tool_title, raw_input, false)
}

pub(super) fn extract_permission_target_preview_for_locale(
    tool_title: &str,
    raw_input: &Value,
    is_en: bool,
) -> Option<String> {
    let obj_opt = raw_input.as_object();
    if let Some(sub_kind) = classify_subagent_tool(tool_title, obj_opt) {
        return match sub_kind {
            SubagentToolKind::Invoke => Some(format_subagent_who(obj_opt).unwrap_or_else(|| {
                if is_en {
                    "Launch Subagent".to_string()
                } else {
                    "派发子智能体".to_string()
                }
            })),
            SubagentToolKind::Define => Some(
                obj_opt
                    .and_then(|m| extract_raw_input_str(m, &["Name", "name"]))
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        if is_en {
                            "Define Subagent".to_string()
                        } else {
                            "定义子智能体".to_string()
                        }
                    }),
            ),
            SubagentToolKind::Manage => Some(format_manage_subagents_action(obj_opt, is_en)),
            SubagentToolKind::SendMessage => Some(
                obj_opt
                    .and_then(|m| extract_raw_input_str(m, &["Recipient", "recipient"]))
                    .map(|r| {
                        let short_r = truncate_clean(r, 12);
                        if is_en {
                            format!("Subagent {}", short_r)
                        } else {
                            format!("子智能体 {}", short_r)
                        }
                    })
                    .unwrap_or_else(|| {
                        if is_en {
                            "Subagent message".to_string()
                        } else {
                            "子智能体通信".to_string()
                        }
                    }),
            ),
        };
    }
    if let Some(obj) = obj_opt {
        if let Some(cmd) = extract_raw_input_str(
            obj,
            &["CommandLine", "command", "cmd", "Command", "script", "Script"],
        ) {
            return Some(cmd.to_string());
        }
        if let Some(p) = extract_raw_input_str(
            obj,
            &[
                "TargetFile",
                "AbsolutePath",
                "Path",
                "path",
                "file_path",
                "filePath",
                "target",
                "DirectoryPath",
                "SearchPath",
            ],
        ) {
            return Some(p.to_string());
        }
        if let Some(url) = extract_raw_input_str(obj, &["url", "Url", "URL", "uri"]) {
            return Some(url.to_string());
        }
        if let Some(edits) = obj.get("edits").and_then(|v| v.as_array()) {
            let paths: Vec<String> = edits
                .iter()
                .filter_map(|e| e.get("path").and_then(|v| v.as_str()).map(short_path_tail))
                .take(4)
                .collect();
            if !paths.is_empty() {
                let extra = if edits.len() > paths.len() {
                    format!(" 等 {} 个文件", edits.len())
                } else {
                    String::new()
                };
                return Some(format!("{}{}", paths.join("、"), extra));
            }
        }
        if let Some(paths_arr) = obj.get("paths").and_then(|v| v.as_array()) {
            let paths: Vec<String> = paths_arr
                .iter()
                .filter_map(|v| v.as_str().map(short_path_tail))
                .take(4)
                .collect();
            if !paths.is_empty() {
                return Some(paths.join("、"));
            }
        }
        if let Some(cmds_arr) = obj.get("commands").and_then(|v| v.as_array()) {
            let cmds: Vec<String> = cmds_arr
                .iter()
                .filter_map(|v| {
                    v.as_str()
                        .or_else(|| v.get("command").and_then(|c| c.as_str()))
                        .or_else(|| v.get("name").and_then(|c| c.as_str()))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| truncate_clean(s, 36))
                })
                .take(2)
                .collect();
            if !cmds.is_empty() {
                let extra = if cmds_arr.len() > cmds.len() {
                    format!(" 等 {} 条命令", cmds_arr.len())
                } else {
                    String::new()
                };
                return Some(format!("{}{}", cmds.join("；"), extra));
            }
        }
        if let Some(q) = extract_raw_input_str(obj, &["pattern", "query", "Query", "Pattern"]) {
            return Some(q.to_string());
        }
    }
    let trimmed = tool_title.trim();
    let low = trimmed.to_ascii_lowercase();
    if trimmed.contains(' ')
        && !low.starts_with("run ")
        && !low.starts_with("call ")
        && !low.starts_with("invoke ")
        && !low.starts_with("use ")
        && !low.starts_with("mcp tool ")
        && !low.starts_with("mcp tool:")
    {
        return Some(trimmed.to_string());
    }
    None
}

/// Strips common ACP/MCP invocation wrappers such as `"MCP Tool "`, `"Run "`, `"Call "`,
/// `"Invoke "`, and `"Use "` (case-insensitive, repeatable for stacked prefixes).
pub(super) fn extract_bare_mcp_tool_name(raw: &str) -> &str {
    let mut cur = raw.trim();
    loop {
        let low = cur.to_ascii_lowercase();
        let next = if low.starts_with("mcp tool ") {
            Some(cur["mcp tool ".len()..].trim())
        } else if low.starts_with("mcp tool:") {
            Some(cur["mcp tool:".len()..].trim())
        } else if let Some((head, rest)) = cur.split_once(char::is_whitespace) {
            if matches!(
                head.to_ascii_lowercase().as_str(),
                "run" | "call" | "invoke" | "use"
            ) {
                Some(rest.trim())
            } else {
                None
            }
        } else {
            None
        };
        match next {
            Some(r) if !r.is_empty() && r.len() < cur.len() => cur = r,
            _ => break,
        }
    }
    cur
}

fn strip_tool_invocation_prefix(raw: &str) -> &str {
    extract_bare_mcp_tool_name(raw)
}

fn human_tool_display_name(tool_title: &str) -> String {
    let bare = strip_tool_invocation_prefix(tool_title);
    if let Some(rest) = bare.strip_prefix("mcp_") {
        let rest_trim = rest.trim();
        if !rest_trim.is_empty() {
            return rest_trim.to_string();
        }
    }
    bare.to_string()
}

fn infer_mcp_or_tool_purpose_zh(
    tool_title: &str,
    raw_input: &Value,
    target_preview: Option<&str>,
) -> Option<(Option<String>, String)> {
    let bare = strip_tool_invocation_prefix(tool_title);
    let low = bare.to_ascii_lowercase();
    let is_mcp = tool_title.to_ascii_lowercase().contains("mcp")
        || low.starts_with("mcp_")
        || low.contains("mcp");
    let obj = raw_input.as_object();
    let short_target = target_preview
        .map(short_path_tail)
        .unwrap_or_default();

    // 0. Native ACP subagent & multi-agent orchestration tools
    if let Some(sub_kind) = classify_subagent_tool(tool_title, obj) {
        let cat = Some("子智能体协作".to_string());
        let desc = match sub_kind {
            SubagentToolKind::Invoke => {
                let who = format_subagent_who(obj);
                let prompt = obj.and_then(|m| {
                    extract_raw_input_str(m, &["Prompt", "prompt", "prompt_preview"])
                });
                match (who, prompt) {
                    (Some(w), Some(p)) => {
                        format!("在后台派发子智能体「{}」执行任务：{}", w, truncate_clean(p, 56))
                    }
                    (Some(w), None) => {
                        format!("在后台启动并派发子智能体「{}」协助执行任务", w)
                    }
                    (None, Some(p)) => {
                        format!("在后台派发子智能体执行任务：{}", truncate_clean(p, 56))
                    }
                    (None, None) => "在后台启动并派发子智能体协助执行当前任务".to_string(),
                }
            }
            SubagentToolKind::Define => {
                let name = obj.and_then(|m| extract_raw_input_str(m, &["Name", "name"]));
                let d = obj.and_then(|m| extract_raw_input_str(m, &["Description", "description"]));
                match (name, d) {
                    (Some(n), Some(dt)) => {
                        format!("定义子智能体类型「{}」：{}", n, truncate_clean(dt, 52))
                    }
                    (Some(n), None) => {
                        format!("定义子智能体类型「{}」以供当前会话调用", n)
                    }
                    (None, Some(dt)) => format!("定义新的子智能体：{}", truncate_clean(dt, 52)),
                    (None, None) => "定义新的子智能体角色与能力配置".to_string(),
                }
            }
            SubagentToolKind::Manage => {
                let act = obj
                    .and_then(|m| extract_raw_input_str(m, &["Action", "action"]))
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_default();
                match act.as_str() {
                    "list" => "查看当前会话运行中的子智能体列表与状态（只读）".to_string(),
                    "kill_all" => "终止当前会话下所有运行中的子智能体".to_string(),
                    "kill" => "终止指定的运行中子智能体".to_string(),
                    _ => "查询或管理当前会话的子智能体生命周期".to_string(),
                }
            }
            SubagentToolKind::SendMessage => {
                let msg = obj.and_then(|m| extract_raw_input_str(m, &["Message", "message"]));
                match msg {
                    Some(m) => format!("向子智能体发送协作指令：{}", truncate_clean(m, 56)),
                    None => "向运行中的子智能体发送后续协作消息".to_string(),
                }
            }
        };
        return Some((cat, desc));
    }

    // 0b. Built-in Desktop Computer-Use tools (`orlo_desktop_*`)
    if low.contains("orlo_desktop_") {
        if low.contains("orlo_desktop_act") {
            let act = obj
                .and_then(|m| extract_raw_input_str(m, &["action"]))
                .unwrap_or("batch");
            let tref = obj.and_then(|m| extract_raw_input_str(m, &["target_ref", "targetRef"]));
            let desc = match tref {
                Some(r) => format!("在已绑定的桌面软件窗口中执行操控动作（{} · 控件 {}）", act, r),
                None => format!("在已绑定的桌面软件窗口中执行批量操控动作（{}）", act),
            };
            return Some((Some("桌面操控".to_string()), desc));
        }
        if low.contains("orlo_desktop_windows") {
            let act = obj
                .and_then(|m| extract_raw_input_str(m, &["action"]))
                .unwrap_or("list");
            let desc = match act {
                "bind" => "绑定目标桌面软件窗口以允许后续操控".to_string(),
                "unbind" => "解除当前桌面软件窗口绑定".to_string(),
                _ => "列出本机可见桌面窗口列表（只读）".to_string(),
            };
            return Some((Some("桌面操控".to_string()), desc));
        }
        return Some((
            Some("桌面操控 · 只读".to_string()),
            "读取已绑定桌面软件的 UIA 控件树、日志文本或窗口截图（只读）".to_string(),
        ));
    }

    // 1. Batch search / code search / glob / directory listing
    if low.contains("batch_search")
        || low.contains("grep_search")
        || low.contains("find_by_name")
        || low.contains("search_files")
        || low.contains("search_code")
        || low.contains("list_dir")
        || low.contains("list_files")
        || low.ends_with("_glob")
        || low == "glob"
        || low == "grep"
    {
        let cat = Some(if is_mcp { "MCP · 只读".to_string() } else { "只读检查".to_string() });
        if let Some(queries) = obj.and_then(|m| m.get("queries")).and_then(|v| v.as_array()) {
            if !queries.is_empty() {
                let all_glob = queries
                    .iter()
                    .all(|q| q.get("type").and_then(|v| v.as_str()) == Some("glob"));
                let all_git = queries
                    .iter()
                    .all(|q| q.get("type").and_then(|v| v.as_str()) == Some("git"));
                let first_path = queries
                    .iter()
                    .filter_map(|q| q.get("path").and_then(|v| v.as_str()))
                    .map(str::trim)
                    .find(|s| !s.is_empty())
                    .map(short_path_tail);
                let first_pattern = queries
                    .iter()
                    .filter_map(|q| q.get("pattern").and_then(|v| v.as_str()))
                    .map(str::trim)
                    .find(|s| !s.is_empty() && *s != "*" && *s != "**/*");
                let desc = if all_glob {
                    match first_path {
                        Some(p) if queries.len() == 1 => {
                            format!("列出 {} 目录下的文件结构（只读）", p)
                        }
                        _ => "列出工作区目录和文件结构（只读）".to_string(),
                    }
                } else if all_git {
                    "查询 Git 仓库状态或变更记录（只读）".to_string()
                } else if queries.len() == 1 {
                    if let Some(pat) = first_pattern {
                        format!("搜索代码中的「{}」（只读）", truncate_clean(pat, 32))
                    } else {
                        "检索工作区文件与代码内容（只读）".to_string()
                    }
                } else {
                    format!("批量检索工作区文件与代码（共 {} 项只读查询）", queries.len())
                };
                return Some((cat, desc));
            }
        }
        let desc = if low.contains("list_dir") || low.contains("list_files") || low.ends_with("glob") {
            if short_target.is_empty() {
                "查看工作区目录与文件列表（只读）".to_string()
            } else {
                format!("查看 {} 下的目录与文件列表（只读）", short_target)
            }
        } else if !short_target.is_empty() {
            format!("搜索与「{}」相关的代码或文件（只读）", truncate_clean(&short_target, 36))
        } else {
            "检索工作区文件与代码内容（只读）".to_string()
        };
        return Some((cat, desc));
    }

    // 2. Outline / read slices / read file / docs
    if low.contains("quick_outline")
        || low.contains("file_outline")
        || low.contains("read_slices")
        || low.contains("read_file")
        || low.contains("view_file")
        || low.contains("read_resource")
        || low.contains("get_doc")
    {
        let cat = Some(if is_mcp { "MCP · 只读".to_string() } else { "读取文件".to_string() });
        let desc = if low.contains("outline") {
            if short_target.is_empty() {
                "查看文件符号与代码结构大纲（只读）".to_string()
            } else {
                format!("查看 {} 的代码结构大纲（只读）", short_target)
            }
        } else if low.contains("get_doc") || low.contains("read_resource") {
            "查阅外部文档或工具资源内容（只读）".to_string()
        } else if short_target.is_empty() {
            "读取工作区文件内容或代码片段（只读）".to_string()
        } else {
            format!("读取 {} 的内容或代码片段（只读）", short_target)
        };
        return Some((cat, desc));
    }

    // 3. Batch edit / file edit / write
    if low.contains("apply_edits")
        || low.contains("edit_file")
        || low.contains("write_file")
        || low.contains("replace_file")
        || low.contains("multi_replace")
        || low.contains("patch_file")
    {
        let cat = Some(if low.contains("write_file") {
            "写入文件".to_string()
        } else {
            "修改文件".to_string()
        });
        let edit_count = obj
            .and_then(|m| m.get("edits"))
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let desc = if !short_target.is_empty() {
            format!("修改或更新 {}", short_target)
        } else if edit_count > 1 {
            format!("批量修改工作区中的 {} 个文件", edit_count)
        } else {
            "修改或写入工作区文件".to_string()
        };
        return Some((cat, desc));
    }

    // 4. Batch checks / commands
    if low.contains("run_checks") {
        let count = obj
            .and_then(|m| m.get("commands"))
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let desc = if !short_target.is_empty() {
            format!("运行项目检查命令：{}", truncate_clean(&short_target, 56))
        } else if count > 0 {
            format!("并行运行 {} 项项目检查或测试命令", count)
        } else {
            "运行项目检查或自动化测试命令".to_string()
        };
        return Some((Some("执行命令".to_string()), desc));
    }

    // 5. Web / docs search & fetch
    if low.contains("search_web") || low.contains("web_search") || low.contains("search_docs") {
        let cat = Some(if is_mcp { "MCP · 只读".to_string() } else { "网络请求".to_string() });
        let desc = if !short_target.is_empty() {
            format!("检索「{}」相关文档与资料（只读）", truncate_clean(&short_target, 40))
        } else {
            "检索在线文档或参考资料（只读）".to_string()
        };
        return Some((cat, desc));
    }

    // 6. Local knowledge / memory / workflow runtime tools
    if low.contains("knowledge") {
        return Some((
            Some(if is_mcp { "MCP · 只读".to_string() } else { "只读检查".to_string() }),
            "检索本地知识库文档（只读）".to_string(),
        ));
    }
    if low.contains("memory") {
        return Some((
            Some("MCP 工具".to_string()),
            "查询或更新本地记忆库条目".to_string(),
        ));
    }

    None
}

pub(super) fn split_shell_tokens(cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut chars = cmd.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                } else {
                    cur.push(c);
                }
            }
            None => {
                if c == '"' || c == '\'' {
                    quote = Some(c);
                } else if c.is_whitespace() {
                    if !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                    }
                } else {
                    cur.push(c);
                }
            }
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub(super) fn summarize_target_list(items: &[String]) -> String {
    let cleaned: Vec<String> = items
        .iter()
        .filter(|t| !t.is_empty() && !t.starts_with('-'))
        .map(|t| short_path_tail(t))
        .collect();
    match cleaned.len() {
        0 => String::new(),
        1 => cleaned[0].clone(),
        2 => format!("{}、{}", cleaned[0], cleaned[1]),
        n => format!("{} 等 {} 个对象", cleaned[0], n),
    }
}

pub(super) fn infer_command_purpose_zh(cmd: &str) -> Option<(String, String)> {
    let tokens = split_shell_tokens(cmd);
    if tokens.is_empty() {
        return None;
    }
    // Skip leading env assignments or PowerShell call operator `&`
    let mut idx = 0usize;
    while idx < tokens.len() {
        let t = tokens[idx].as_str();
        if t == "&" || (t.contains('=') && !t.starts_with('-')) {
            idx += 1;
        } else {
            break;
        }
    }
    if idx >= tokens.len() {
        return None;
    }
    let bin_raw = tokens[idx].rsplit(['/', '\\']).next().unwrap_or(&tokens[idx]);
    let bin = bin_raw
        .trim_end_matches(".exe")
        .trim_end_matches(".cmd")
        .trim_end_matches(".bat")
        .to_ascii_lowercase();
    let rest = &tokens[idx + 1..];

    if bin == "git" {
        // Parse past global git flags like `-C <dir>`, `-c <k=v>`, `--git-dir <dir>`
        let mut gi = 0usize;
        while gi < rest.len() {
            let f = rest[gi].as_str();
            if matches!(f, "-C" | "-c" | "--git-dir" | "--work-tree") {
                gi += 2;
            } else if f.starts_with('-') {
                gi += 1;
            } else {
                break;
            }
        }
        if let Some(sub) = rest.get(gi).map(|s| s.to_ascii_lowercase()) {
            let sub_args = &rest[gi + 1..];
            let targets = summarize_target_list(sub_args);
            let target_prefix = if targets.is_empty() {
                String::new()
            } else {
                format!(" {} 的", targets)
            };
            let has_stat = sub_args.iter().any(|a| a == "--stat" || a == "--shortstat" || a == "--name-status");
            let desc = match sub.as_str() {
                "diff" if has_stat => format!("查看{} Git 变更统计（只读检查，不修改代码）", target_prefix),
                "diff" => format!("查看{} Git 代码差异（只读检查，不修改代码）", target_prefix),
                "status" => "检查 Git 仓库工作区与暂存区状态（只读）".to_string(),
                "log" | "show" => format!("查看{} Git 提交历史或详情（只读）", target_prefix),
                "add" => format!("将{}改动加入 Git 暂存区", if targets.is_empty() { "当前" } else { &targets }),
                "commit" => "将已暂存修改提交到本地 Git 仓库".to_string(),
                "push" => "将本地 Git 提交推送至远程仓库（外部同步操作）".to_string(),
                "pull" | "fetch" => "从远程仓库拉取最新代码或分支信息".to_string(),
                "checkout" | "switch" | "branch" => "查看或切换 Git 分支/检出工作区文件".to_string(),
                "reset" | "clean" | "revert" => "回退或清理 Git 工作区改动（请确认不影响未保存内容）".to_string(),
                "stash" => "暂存或恢复 Git 工作区改动".to_string(),
                _ => format!("执行 Git `{}` 命令", sub),
            };
            let cat = if matches!(sub.as_str(), "diff" | "status" | "log" | "show") {
                "只读检查"
            } else {
                "执行命令"
            };
            return Some((cat.to_string(), desc));
        }
    }

    if bin == "cargo" {
        if let Some(sub) = rest.first().map(|s| s.to_ascii_lowercase()) {
            let desc = match sub.as_str() {
                "test" => "运行 Rust 单元测试与集成测试，验证代码修改是否正确".to_string(),
                "check" | "clippy" => "执行 Rust 静态类型与代码质量检查".to_string(),
                "build" => "编译 Rust 工程二进制产物".to_string(),
                "run" => "编译并运行 Rust 程序".to_string(),
                "add" | "update" => "添加或更新 Cargo 依赖包".to_string(),
                _ => format!("执行 Cargo `{}` 构建任务", sub),
            };
            return Some(("执行命令".to_string(), desc));
        }
    }

    if matches!(bin.as_str(), "npm" | "pnpm" | "yarn" | "bun") {
        let joined = rest.join(" ").to_ascii_lowercase();
        let desc = if joined.contains("test") || joined.contains("vitest") || joined.contains("jest") {
            "运行前端自动化测试，验证逻辑是否正常".to_string()
        } else if joined.contains("build") {
            "执行前端工程打包编译，验证构建产物".to_string()
        } else if joined.contains("install") || joined.starts_with("i ") || joined == "i" || joined.starts_with("add ") {
            "安装或更新前端依赖包".to_string()
        } else if joined.contains("lint") || joined.contains("tsc") || joined.contains("typecheck") {
            "运行前端代码规范或 TypeScript 类型检查".to_string()
        } else {
            format!("通过 {} 执行项目脚本命令", bin)
        };
        return Some(("执行命令".to_string(), desc));
    }

    if matches!(bin.as_str(), "pytest" | "vitest" | "jest" | "unittest") {
        let targets = summarize_target_list(rest);
        let desc = if targets.is_empty() {
            "运行自动化测试，验证功能与回归情况".to_string()
        } else {
            format!("运行 {} 自动化测试，验证修改是否正确", targets)
        };
        return Some(("执行命令".to_string(), desc));
    }

    if matches!(bin.as_str(), "tsc" | "uv4" | "c51" | "armcc" | "make" | "cmake" | "msbuild") {
        return Some(("执行命令".to_string(), format!("调用 {} 执行工程编译或静态校验", bin_raw)));
    }

    if matches!(bin.as_str(), "python" | "python3" | "py" | "node" | "powershell" | "pwsh") {
        let low_all = cmd.to_ascii_lowercase();
        if let Some(script) = rest
            .iter()
            .find(|t| {
                let l = t.to_ascii_lowercase();
                l.ends_with(".py") || l.ends_with(".js") || l.ends_with(".mjs") || l.ends_with(".ts") || l.ends_with(".ps1")
            })
        {
            let sname = short_path_tail(script);
            let sl = sname.to_ascii_lowercase();
            let desc = if sl.contains("test") {
                format!("运行测试脚本 {} 以验证修改效果", sname)
            } else if sl.contains("check") || sl.contains("lint") || sl.contains("verify") {
                format!("运行检查脚本 {} 以校验工程状态", sname)
            } else if sl.contains("build") || sl.contains("pack") || sl.contains("export") {
                format!("运行构建/打包脚本 {}", sname)
            } else {
                format!("运行本地脚本 {}", sname)
            };
            return Some(("执行命令".to_string(), desc));
        }
        if low_all.contains("unittest") || low_all.contains("pytest") {
            return Some(("执行命令".to_string(), "运行 Python 自动化测试以验证修改".to_string()));
        }
        return Some(("执行命令".to_string(), format!("使用 {} 执行本地命令或脚本片段", bin)));
    }

    if matches!(bin.as_str(), "rm" | "del" | "rmdir" | "remove-item") {
        let targets = summarize_target_list(rest);
        let desc = if targets.is_empty() {
            "删除指定文件或目录（不可逆操作，请核对路径）".to_string()
        } else {
            format!("删除 {}（不可逆操作，请核对路径）", targets)
        };
        return Some(("删除文件".to_string(), desc));
    }

    if matches!(bin.as_str(), "mv" | "move" | "move-item" | "ren" | "rename-item") {
        return Some(("修改文件".to_string(), "移动或重命名本地文件/目录".to_string()));
    }

    if matches!(bin.as_str(), "cp" | "copy" | "copy-item" | "xcopy" | "robocopy") {
        return Some(("写入文件".to_string(), "复制本地文件或目录到目标位置".to_string()));
    }

    if matches!(bin.as_str(), "mkdir" | "md" | "new-item") {
        return Some(("写入文件".to_string(), "创建新目录或文件".to_string()));
    }

    if matches!(
        bin.as_str(),
        "rg" | "grep" | "findstr" | "select-string" | "find" | "ls" | "dir" | "get-childitem" | "tree"
    ) {
        return Some(("只读检查".to_string(), "检索目录结构或搜索文件内容（只读）".to_string()));
    }

    if matches!(bin.as_str(), "cat" | "type" | "get-content" | "head" | "tail") {
        let targets = summarize_target_list(rest);
        let desc = if targets.is_empty() {
            "读取查看本地文件内容（只读）".to_string()
        } else {
            format!("读取查看 {} 内容（只读）", targets)
        };
        return Some(("读取文件".to_string(), desc));
    }

    if matches!(bin.as_str(), "curl" | "wget" | "invoke-webrequest" | "invoke-restmethod") {
        return Some(("网络请求".to_string(), "发起 HTTP 网络请求或调试接口".to_string()));
    }

    if matches!(bin.as_str(), "stop-process" | "taskkill" | "kill") {
        return Some(("敏感操作".to_string(), "终止指定的本机运行进程".to_string()));
    }

    None
}

fn infer_command_purpose_en(cmd: &str) -> Option<(String, String)> {
    let tokens = split_shell_tokens(cmd);
    if tokens.is_empty() {
        return None;
    }
    let mut idx = 0usize;
    while idx < tokens.len() {
        let t = tokens[idx].as_str();
        if t == "&" || (t.contains('=') && !t.starts_with('-')) {
            idx += 1;
        } else {
            break;
        }
    }
    if idx >= tokens.len() {
        return None;
    }
    let bin_raw = tokens[idx].rsplit(['/', '\\']).next().unwrap_or(&tokens[idx]);
    let bin = bin_raw
        .trim_end_matches(".exe")
        .trim_end_matches(".cmd")
        .trim_end_matches(".bat")
        .to_ascii_lowercase();
    let rest = &tokens[idx + 1..];

    if bin == "git" {
        let mut gi = 0usize;
        while gi < rest.len() {
            let f = rest[gi].as_str();
            if matches!(f, "-C" | "-c" | "--git-dir" | "--work-tree") {
                gi += 2;
            } else if f.starts_with('-') {
                gi += 1;
            } else {
                break;
            }
        }
        if let Some(sub) = rest.get(gi).map(|s| s.to_ascii_lowercase()) {
            let sub_args = &rest[gi + 1..];
            let has_stat = sub_args
                .iter()
                .any(|a| a == "--stat" || a == "--shortstat" || a == "--name-status");
            let desc = match sub.as_str() {
                "diff" if has_stat => "Inspect Git diff summary (read-only)".to_string(),
                "diff" => "Inspect Git code changes (read-only)".to_string(),
                "status" => "Check Git repository status (read-only)".to_string(),
                "log" | "show" => "Inspect Git commit history (read-only)".to_string(),
                "add" => "Stage modified files for Git commit".to_string(),
                "commit" => "Create a local Git commit".to_string(),
                "push" => "Push local Git commits to remote repository".to_string(),
                "pull" | "fetch" => "Fetch or pull latest changes from remote Git".to_string(),
                "checkout" | "switch" | "branch" => "Inspect or switch Git branch".to_string(),
                "reset" | "clean" | "revert" => "Reset or clean Git working tree changes".to_string(),
                "stash" => "Stash or restore working tree changes".to_string(),
                _ => format!("Run Git `{}` command", sub),
            };
            let cat = if matches!(sub.as_str(), "diff" | "status" | "log" | "show") {
                "Read-only Check"
            } else {
                "Run Command"
            };
            return Some((cat.to_string(), desc));
        }
    }
    if bin == "cargo" {
        if let Some(sub) = rest.first().map(|s| s.to_ascii_lowercase()) {
            let desc = match sub.as_str() {
                "test" => "Run Rust unit and integration tests".to_string(),
                "check" | "clippy" => "Run Rust type check and linter".to_string(),
                "build" => "Compile Rust workspace binaries".to_string(),
                "run" => "Build and run Rust target".to_string(),
                _ => format!("Run Cargo `{}` task", sub),
            };
            return Some(("Run Command".to_string(), desc));
        }
    }
    if matches!(bin.as_str(), "npm" | "pnpm" | "yarn" | "bun") {
        let joined = rest.join(" ").to_ascii_lowercase();
        let desc = if joined.contains("test") || joined.contains("vitest") || joined.contains("jest") {
            "Run frontend automated tests".to_string()
        } else if joined.contains("build") {
            "Build frontend production bundle".to_string()
        } else if joined.contains("install") || joined.starts_with("i ") || joined == "i" {
            "Install or update frontend dependencies".to_string()
        } else {
            format!("Run project script via {}", bin)
        };
        return Some(("Run Command".to_string(), desc));
    }
    if matches!(bin.as_str(), "rm" | "del" | "rmdir" | "remove-item") {
        return Some((
            "Delete File".to_string(),
            "Delete specified files or directories (irreversible)".to_string(),
        ));
    }
    if matches!(
        bin.as_str(),
        "rg" | "grep" | "findstr" | "select-string" | "find" | "ls" | "dir" | "get-childitem" | "tree"
    ) {
        return Some((
            "Read-only Check".to_string(),
            "Search directory structure or file contents (read-only)".to_string(),
        ));
    }
    if matches!(bin.as_str(), "curl" | "wget" | "invoke-webrequest" | "invoke-restmethod") {
        return Some((
            "Network".to_string(),
            "Send an HTTP request to an endpoint".to_string(),
        ));
    }
    None
}

fn infer_mcp_or_tool_purpose_en(
    tool_title: &str,
    raw_input: &Value,
    target_preview: Option<&str>,
) -> Option<(Option<String>, String)> {
    let bare = strip_tool_invocation_prefix(tool_title);
    let low = bare.to_ascii_lowercase();
    let is_mcp = tool_title.to_ascii_lowercase().contains("mcp")
        || low.starts_with("mcp_")
        || low.contains("mcp");
    let obj = raw_input.as_object();
    let short_target = target_preview.map(short_path_tail).unwrap_or_default();

    if let Some(sub_kind) = classify_subagent_tool(tool_title, obj) {
        let cat = Some("Subagent".to_string());
        let desc = match sub_kind {
            SubagentToolKind::Invoke => {
                let who = format_subagent_who(obj);
                let prompt = obj.and_then(|m| {
                    extract_raw_input_str(m, &["Prompt", "prompt", "prompt_preview"])
                });
                match (who, prompt) {
                    (Some(w), Some(p)) => {
                        format!("Launch background subagent \"{}\": {}", w, truncate_clean(p, 56))
                    }
                    (Some(w), None) => {
                        format!("Launch background subagent \"{}\" to assist with task", w)
                    }
                    (None, Some(p)) => {
                        format!("Launch background subagent: {}", truncate_clean(p, 56))
                    }
                    (None, None) => {
                        "Launch background subagent to assist with current task".to_string()
                    }
                }
            }
            SubagentToolKind::Define => {
                let name = obj.and_then(|m| extract_raw_input_str(m, &["Name", "name"]));
                let d = obj.and_then(|m| extract_raw_input_str(m, &["Description", "description"]));
                match (name, d) {
                    (Some(n), Some(dt)) => {
                        format!("Define subagent type \"{}\": {}", n, truncate_clean(dt, 52))
                    }
                    (Some(n), None) => {
                        format!("Define subagent type \"{}\" for this conversation", n)
                    }
                    (None, Some(dt)) => format!("Define a new subagent: {}", truncate_clean(dt, 52)),
                    (None, None) => "Define a new subagent type and configuration".to_string(),
                }
            }
            SubagentToolKind::Manage => {
                let act = obj
                    .and_then(|m| extract_raw_input_str(m, &["Action", "action"]))
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_default();
                match act.as_str() {
                    "list" => "List active subagents in this conversation (read-only)".to_string(),
                    "kill_all" => "Terminate all active subagents in this conversation".to_string(),
                    "kill" => "Terminate the specified active subagent(s)".to_string(),
                    _ => "Inspect or manage active subagent lifecycle".to_string(),
                }
            }
            SubagentToolKind::SendMessage => {
                let msg = obj.and_then(|m| extract_raw_input_str(m, &["Message", "message"]));
                match msg {
                    Some(m) => format!("Send message to active subagent: {}", truncate_clean(m, 56)),
                    None => "Send a follow-up message to an active subagent".to_string(),
                }
            }
        };
        return Some((cat, desc));
    }

    if low.contains("orlo_desktop_") {
        if low.contains("orlo_desktop_act") {
            let act = obj
                .and_then(|m| extract_raw_input_str(m, &["action"]))
                .unwrap_or("batch");
            return Some((
                Some("Desktop Control".to_string()),
                format!("Perform desktop UI action ({}) inside the bound target window", act),
            ));
        }
        if low.contains("orlo_desktop_windows") {
            let act = obj
                .and_then(|m| extract_raw_input_str(m, &["action"]))
                .unwrap_or("list");
            let desc = match act {
                "bind" => "Bind a target desktop application window for automation".to_string(),
                "unbind" => "Unbind the active desktop application window".to_string(),
                _ => "List visible desktop windows (read-only)".to_string(),
            };
            return Some((Some("Desktop Control".to_string()), desc));
        }
        return Some((
            Some("Desktop · Read-only".to_string()),
            "Inspect UIA controls, read log text, or capture a screenshot of the bound window (read-only)".to_string(),
        ));
    }

    if low.contains("batch_search")
        || low.contains("grep_search")
        || low.contains("find_by_name")
        || low.contains("search_files")
        || low.contains("search_code")
        || low.contains("list_dir")
        || low.contains("list_files")
        || low.ends_with("_glob")
        || low == "glob"
        || low == "grep"
    {
        let cat = Some(if is_mcp {
            "MCP · Read-only".to_string()
        } else {
            "Read-only Check".to_string()
        });
        if let Some(queries) = obj.and_then(|m| m.get("queries")).and_then(|v| v.as_array()) {
            if !queries.is_empty() {
                let all_glob = queries
                    .iter()
                    .all(|q| q.get("type").and_then(|v| v.as_str()) == Some("glob"));
                let all_git = queries
                    .iter()
                    .all(|q| q.get("type").and_then(|v| v.as_str()) == Some("git"));
                let desc = if all_glob {
                    "List workspace files and directories (read-only)".to_string()
                } else if all_git {
                    "Inspect Git status or history (read-only)".to_string()
                } else {
                    format!("Search workspace code & files ({} read-only queries)", queries.len())
                };
                return Some((cat, desc));
            }
        }
        return Some((cat, "Search workspace files and code (read-only)".to_string()));
    }
    if low.contains("quick_outline")
        || low.contains("file_outline")
        || low.contains("read_slices")
        || low.contains("read_file")
        || low.contains("view_file")
        || low.contains("read_resource")
        || low.contains("get_doc")
    {
        let cat = Some(if is_mcp {
            "MCP · Read-only".to_string()
        } else {
            "Read File".to_string()
        });
        let desc = if short_target.is_empty() {
            "Read file outline or code snippets (read-only)".to_string()
        } else {
            format!("Read {} (read-only)", short_target)
        };
        return Some((cat, desc));
    }
    if low.contains("apply_edits")
        || low.contains("edit_file")
        || low.contains("write_file")
        || low.contains("replace_file")
        || low.contains("multi_replace")
    {
        let cat = Some(if low.contains("write_file") {
            "Write File".to_string()
        } else {
            "Edit File".to_string()
        });
        let desc = if !short_target.is_empty() {
            format!("Edit {}", short_target)
        } else {
            "Modify workspace files".to_string()
        };
        return Some((cat, desc));
    }
    if low.contains("run_checks") {
        return Some((
            Some("Run Command".to_string()),
            "Run project checks and verification commands".to_string(),
        ));
    }
    if low.contains("search_web") || low.contains("web_search") || low.contains("search_docs") {
        let cat = Some(if is_mcp {
            "MCP · Read-only".to_string()
        } else {
            "Network".to_string()
        });
        return Some((cat, "Search online documentation and references (read-only)".to_string()));
    }
    None
}

#[allow(dead_code)]
pub(crate) fn build_permission_purpose(
    tool_title: &str,
    tool_kind: &str,
    raw_input: &Value,
    tc_content: Option<&str>,
    agent_rationale: Option<&str>,
) -> PermissionPurposeInfo {
    build_permission_purpose_for_locale(tool_title, tool_kind, raw_input, tc_content, agent_rationale, false)
}

pub(crate) fn build_permission_purpose_for_locale(
    tool_title: &str,
    tool_kind: &str,
    raw_input: &Value,
    tc_content: Option<&str>,
    agent_rationale: Option<&str>,
    is_en: bool,
) -> PermissionPurposeInfo {
    let target_preview = extract_permission_target_preview_for_locale(tool_title, raw_input, is_en);
    let obj = raw_input.as_object();
    let is_subagent_tool = classify_subagent_tool(tool_title, obj).is_some();

    let explicit_summary = obj
        .and_then(|m| {
            let keys: &[&str] = if is_subagent_tool {
                &[
                    "purpose",
                    "Purpose",
                    "reason",
                    "Reason",
                    "toolSummary",
                    "tool_summary",
                ]
            } else {
                &[
                    "purpose",
                    "Purpose",
                    "reason",
                    "Reason",
                    "explanation",
                    "Explanation",
                    "description",
                    "Description",
                    "toolSummary",
                    "tool_summary",
                    "summary",
                    "Summary",
                    "Instruction",
                    "instruction",
                    "intent",
                    "Intent",
                ]
            };
            extract_raw_input_str(m, keys).map(String::from)
        })
        .or_else(|| {
            if is_subagent_tool {
                None
            } else {
                tc_content
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            }
        });

    let cmd_str = obj
        .and_then(|m| {
            extract_raw_input_str(
                m,
                &["CommandLine", "command", "cmd", "Command", "script", "Script"],
            )
        })
        .or_else(|| {
            if tool_kind == "execute" {
                Some(tool_title.trim())
            } else {
                None
            }
        });

    if is_en {
        let (cmd_cat, cmd_en) = cmd_str
            .and_then(infer_command_purpose_en)
            .map(|(c, d)| (Some(c), Some(d)))
            .unwrap_or((None, None));
        let (tool_cat, tool_en) = if cmd_en.is_none() {
            infer_mcp_or_tool_purpose_en(tool_title, raw_input, target_preview.as_deref())
                .map(|(c, d)| (c, Some(d)))
                .unwrap_or((None, None))
        } else {
            (None, None)
        };
        let low_title = tool_title.trim().to_ascii_lowercase();
        let default_cat = if let Some(c) = cmd_cat.or(tool_cat) {
            c
        } else if low_title.starts_with("mcp_") || low_title.contains("mcp") {
            "MCP Tool".to_string()
        } else {
            match tool_kind {
                "execute" => "Run Command".to_string(),
                "edit" => {
                    if low_title.contains("write") || low_title.contains("create") {
                        "Write File".to_string()
                    } else {
                        "Edit File".to_string()
                    }
                }
                "delete" => "Delete File".to_string(),
                "read" => "Read File".to_string(),
                "search" => "Search Code".to_string(),
                "fetch" => "Network".to_string(),
                _ => "Sensitive Action".to_string(),
            }
        };
        let inferred_en = if let Some(d) = cmd_en.or(tool_en) {
            d
        } else {
            let short_target = target_preview.as_deref().map(short_path_tail).unwrap_or_default();
            let clean_tool = human_tool_display_name(tool_title);
            let low_target = short_target.to_ascii_lowercase();
            let same_as_tool = short_target.is_empty()
                || short_target.eq_ignore_ascii_case(tool_title.trim())
                || short_target.eq_ignore_ascii_case(&clean_tool)
                || low_title.contains(&low_target);
            match tool_kind {
                "read" => if short_target.is_empty() { "Read local file contents".to_string() } else { format!("Read {}", short_target) },
                "search" => if short_target.is_empty() { "Search workspace files and code".to_string() } else { format!("Search for \"{}\"", truncate_clean(&short_target, 40)) },
                "edit" => if short_target.is_empty() { "Modify workspace file".to_string() } else { format!("Modify {}", short_target) },
                "delete" => if short_target.is_empty() { "Delete workspace file (irreversible)".to_string() } else { format!("Delete {} (irreversible)", short_target) },
                "fetch" => if short_target.is_empty() { "Fetch external network resource".to_string() } else { format!("Request {}", truncate_clean(&short_target, 60)) },
                "execute" => if short_target.is_empty() { format!("Run command `{}`", truncate_clean(&clean_tool, 48)) } else { format!("Run command: {}", truncate_clean(&short_target, 64)) },
                _ => if same_as_tool { format!("Invoke tool `{}`", truncate_clean(&clean_tool, 48)) } else { format!("Run `{}` on {}", truncate_clean(&clean_tool, 32), truncate_clean(&short_target, 48)) },
            }
        };
        let clean_rationale = agent_rationale
            .map(str::trim)
            .filter(|s| s.chars().count() >= 6)
            .map(|s| truncate_clean(s, 140));
        let (purpose, purpose_source) = if let Some(ref exp) = explicit_summary {
            (truncate_clean(exp, 140), "tool_summary".to_string())
        } else if let Some(ref rat) = clean_rationale {
            (rat.clone(), "agent_intent".to_string())
        } else {
            (inferred_en, "inferred".to_string())
        };
        let secondary_rationale = clean_rationale.filter(|rat| {
            !purpose.contains(rat.as_str()) && !rat.contains(purpose.as_str())
        });
        return PermissionPurposeInfo {
            purpose,
            purpose_source,
            action_category: default_cat,
            target_preview,
            agent_rationale: secondary_rationale,
        };
    }

    let (cmd_cat, cmd_zh) = cmd_str
        .and_then(infer_command_purpose_zh)
        .map(|(c, d)| (Some(c), Some(d)))
        .unwrap_or((None, None));

    let (tool_cat, tool_zh) = if cmd_zh.is_none() {
        infer_mcp_or_tool_purpose_zh(tool_title, raw_input, target_preview.as_deref())
            .map(|(c, d)| (c, Some(d)))
            .unwrap_or((None, None))
    } else {
        (None, None)
    };

    let low_title = tool_title.trim().to_ascii_lowercase();
    let default_cat = if let Some(c) = cmd_cat.or(tool_cat) {
        c
    } else if low_title.starts_with("mcp_") || low_title.contains("mcp") {
        "MCP 工具".to_string()
    } else {
        match tool_kind {
            "execute" => "执行命令".to_string(),
            "edit" => {
                if low_title.contains("write") || low_title.contains("create") {
                    "写入文件".to_string()
                } else {
                    "修改文件".to_string()
                }
            }
            "delete" => "删除文件".to_string(),
            "read" => "读取文件".to_string(),
            "search" => "检索代码".to_string(),
            "fetch" => "网络请求".to_string(),
            _ => "敏感操作".to_string(),
        }
    };

    let inferred_zh = if let Some(d) = cmd_zh.or(tool_zh) {
        d
    } else {
        let short_target = target_preview
            .as_deref()
            .map(short_path_tail)
            .unwrap_or_default();
        let bytes_hint = obj
            .and_then(|m| m.get("bytes").and_then(|v| v.as_u64()))
            .map(|b| format!("（约 {} 字节）", b))
            .unwrap_or_default();
        match tool_kind {
            "read" => {
                if short_target.is_empty() {
                    "读取本地文件以获取上下文内容".to_string()
                } else {
                    format!("读取 {} 内容以获取上下文", short_target)
                }
            }
            "search" => {
                if short_target.is_empty() {
                    "检索项目代码或目录信息".to_string()
                } else {
                    format!("检索与「{}」相关的代码或文件", truncate_clean(&short_target, 40))
                }
            }
            "edit" => {
                if short_target.is_empty() {
                    format!("修改或写入工作区文件{}", bytes_hint)
                } else {
                    format!("修改或写入文件 {}{}", short_target, bytes_hint)
                }
            }
            "delete" => {
                if short_target.is_empty() {
                    "删除工作区文件（不可逆，请确认）".to_string()
                } else {
                    format!("删除文件 {}（不可逆，请确认）", short_target)
                }
            }
            "fetch" => {
                if short_target.is_empty() {
                    "访问外部网络地址以获取信息".to_string()
                } else {
                    format!("请求外部资源 {}", truncate_clean(&short_target, 60))
                }
            }
            "execute" => {
                if short_target.is_empty() {
                    format!("执行终端命令「{}」", truncate_clean(tool_title, 48))
                } else {
                    format!("在工作目录中执行终端命令：{}", truncate_clean(&short_target, 64))
                }
            }
            _ => {
                let clean_tool = human_tool_display_name(tool_title);
                let low_target = short_target.to_ascii_lowercase();
                let same_as_tool = short_target.is_empty()
                    || short_target.eq_ignore_ascii_case(tool_title.trim())
                    || short_target.eq_ignore_ascii_case(&clean_tool)
                    || low_title.contains(&low_target);
                if same_as_tool {
                    format!("调用「{}」执行操作", truncate_clean(&clean_tool, 48))
                } else {
                    format!(
                        "通过「{}」处理 {}",
                        truncate_clean(&clean_tool, 32),
                        truncate_clean(&short_target, 48)
                    )
                }
            }
        }
    };

    let clean_rationale = agent_rationale
        .map(str::trim)
        .filter(|s| s.chars().count() >= 6)
        .map(|s| truncate_clean(s, 140));

    let (purpose, purpose_source) = if let Some(ref exp) = explicit_summary {
        let exp_clean = truncate_clean(exp, 140);
        if has_cjk(&exp_clean) {
            (exp_clean, "tool_summary".to_string())
        } else if !inferred_zh.is_empty() && !inferred_zh.contains(&exp_clean) {
            if inferred_zh.contains('（') {
                (
                    format!("{} · {}", inferred_zh, exp_clean),
                    "tool_summary".to_string(),
                )
            } else {
                (
                    format!("{}（{}）", inferred_zh, exp_clean),
                    "tool_summary".to_string(),
                )
            }
        } else {
            (exp_clean, "tool_summary".to_string())
        }
    } else if let Some(ref rat) = clean_rationale {
        if has_cjk(rat) || inferred_zh.is_empty() {
            (rat.clone(), "agent_intent".to_string())
        } else {
            (inferred_zh.clone(), "inferred".to_string())
        }
    } else {
        (inferred_zh.clone(), "inferred".to_string())
    };

    // Only surface secondary context when it is human-readable Chinese and adds info beyond purpose
    // (suppress noisy raw English internal chain-of-thought fragments).
    let secondary_rationale = clean_rationale.filter(|rat| {
        has_cjk(rat) && !purpose.contains(rat.as_str()) && !rat.contains(purpose.as_str())
    });

    PermissionPurposeInfo {
        purpose,
        purpose_source,
        action_category: default_cat,
        target_preview,
        agent_rationale: secondary_rationale,
    }
}

fn is_safe_single_segment(seg: &str) -> bool {
    let t = seg.trim();
    !t.is_empty()
        && t != "."
        && t != ".."
        && !t.contains('/')
        && !t.contains('\\')
        && !t.contains("..")
}

fn has_hard_denied_sandbox_basename(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower == ".env"
        || lower.starts_with(".env.")
        || matches!(
            lower.as_str(),
            "runtime.db"
                | "runtime.db-wal"
                | "runtime.db-shm"
                | "local.overrides.json"
                | "custom_providers.json"
        )
}

impl SupervisorManager {
    #[cfg(test)]
    pub(super) fn resolve_sandboxed_path(&self, cwd: &str, raw_path: &str) -> Result<PathBuf, String> {
        self.resolve_sandboxed_path_for_session(cwd, None, None, false, raw_path)
    }

    pub(super) fn resolve_sandboxed_path_for_session(
        &self,
        cwd: &str,
        run_id: Option<&str>,
        step_id: Option<&str>,
        is_write: bool,
        raw_path: &str,
    ) -> Result<PathBuf, String> {
        let base_raw = if cwd.trim().is_empty() {
            self.data_dir.clone()
        } else {
            PathBuf::from(cwd)
        };
        let base = crate::workspace::canonicalize_best_effort(&base_raw);
        let req_p = PathBuf::from(raw_path);
        let joined = if req_p.is_absolute() {
            req_p
        } else {
            base.join(req_p)
        };
        let canon = if joined.exists() {
            fs::canonicalize(&joined).map_err(|e| format!("Invalid path: {}", e))?
        } else if is_write && run_id.is_some() {
            crate::workspace::canonicalize_best_effort(&joined)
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

        if has_hard_denied_sandbox_basename(&canon) {
            crate::privacy::record_privacy_block(
                &self.data_dir,
                "文件沙箱",
                "敏感路径",
                &format!("阻止访问敏感路径 {}", short_path_tail(raw_path)),
            );
            return Err("Access denied by Privacy Gate (sensitive path)".to_string());
        }

        // Primary root: session workspace `cwd`
        if crate::workspace::path_has_prefix(&canon, &base) {
            let norm = norm_slash(&canon);
            let rel_norm = canon
                .strip_prefix(&base)
                .map(norm_slash)
                .unwrap_or_default();
            if is_sensitive_text(&norm) || is_sensitive_text(raw_path) || is_sensitive_text(&rel_norm) {
                crate::privacy::record_privacy_block(
                    &self.data_dir,
                    "文件沙箱",
                    "敏感路径",
                    &format!("阻止读取敏感路径 {}", short_path_tail(raw_path)),
                );
                return Err("Access denied by Privacy Gate (sensitive path)".to_string());
            }
            return Ok(canon);
        }

        // Run-scoped allowlist for GraphIR workflow nodes whose `cwd` is an external bound workspace:
        // - Writes: strictly confined to `<data_dir>/runs/<run_id>/<step_folder>/` (the node's `OUTPUT_DIR`)
        // - Reads : `<data_dir>/runs/<run_id>/` (upstream node reports), `<data_dir>/knowledge/`,
        //           and host-trusted `readonly_roots` / registered projects
        if let Some(rid) = run_id.map(str::trim).filter(|s| is_safe_single_segment(s)) {
            let this_run_dir =
                crate::workspace::canonicalize_best_effort(&self.data_dir.join("runs").join(rid));
            if is_write {
                if let Some(sid) = step_id.map(str::trim).filter(|s| is_safe_single_segment(s)) {
                    let step_folder = if let Some((n, i)) = sid.split_once('#') {
                        format!("{}_item_{}", n, i)
                    } else {
                        sid.to_string()
                    };
                    let step_out_dir =
                        crate::workspace::canonicalize_best_effort(&this_run_dir.join(&step_folder));
                    if crate::workspace::path_has_prefix(&canon, &step_out_dir) {
                        let rel_in_step = canon
                            .strip_prefix(&step_out_dir)
                            .map(norm_slash)
                            .unwrap_or_default();
                        if is_sensitive_text(&rel_in_step) {
                            return Err("Access denied by Privacy Gate (sensitive path)".to_string());
                        }
                        return Ok(canon);
                    }
                }
            } else {
                if crate::workspace::path_has_prefix(&canon, &this_run_dir) {
                    let rel_in_run = canon
                        .strip_prefix(&this_run_dir)
                        .map(norm_slash)
                        .unwrap_or_default();
                    if is_sensitive_text(&rel_in_run) {
                        return Err("Access denied by Privacy Gate (sensitive path)".to_string());
                    }
                    return Ok(canon);
                }
                let knowledge_dir =
                    crate::workspace::canonicalize_best_effort(&self.data_dir.join("knowledge"));
                let trusted_roots = crate::workspace::TrustedWorkspaceRoots::load(&self.data_dir, &[]);
                let in_knowledge = crate::workspace::path_has_prefix(&canon, &knowledge_dir);
                let in_trusted_external = !crate::workspace::path_has_prefix(&canon, &trusted_roots.data_dir)
                    && trusted_roots.is_trusted_read(&canon);
                if in_knowledge || in_trusted_external {
                    let norm = norm_slash(&canon);
                    if is_sensitive_text(&norm) || is_sensitive_text(raw_path) {
                        return Err("Access denied by Privacy Gate (sensitive path)".to_string());
                    }
                    return Ok(canon);
                }
            }
        }

        Err("Path escapes session workspace cwd".to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn wait_for_human_permission(
        &self,
        live: &Arc<LiveSession>,
        sup_sid: &str,
        tc_id: String,
        tool_title: String,
        tool_kind: String,
        raw_input: Value,
        options: Vec<Value>,
        privacy_warning: Option<String>,
        tc_content: Option<String>,
    ) -> Value {
        let req_id = format!("perm_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let (tx, rx) = oneshot::channel();
        {
            let mut st = live.state.lock().await;
            self.flush_buffers(live, &mut st);
            let is_en = crate::settings::is_english_locale(&self.data_dir);
            let purpose_info = build_permission_purpose_for_locale(
                &tool_title,
                &tool_kind,
                &raw_input,
                tc_content.as_deref(),
                st.last_turn_rationale.as_deref(),
                is_en,
            );
            let pub_info = PendingPermissionPublic {
                request_id: req_id.clone(),
                session_id: sup_sid.to_string(),
                tool_call_id: tc_id,
                tool_title,
                tool_kind,
                raw_input,
                options,
                privacy_warning,
                purpose: purpose_info.purpose,
                purpose_source: purpose_info.purpose_source,
                action_category: purpose_info.action_category,
                target_preview: purpose_info.target_preview,
                agent_rationale: purpose_info.agent_rationale,
                created_at: now_iso_utc(),
            };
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
                let had_expired = !expired.is_empty();
                for k in expired {
                    st.pending_permissions.remove(&k);
                }
                if had_expired {
                    self.publish_inbox_updated("permission_expired", &st.record.session_id);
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
            match (!cancelled)
                .then_some(option_id)
                .flatten()
                .filter(|s| !s.is_empty())
            {
                None => (
                    json!({ "outcome": "cancelled" }),
                    "cancelled".to_string(),
                    "cancelled".to_string(),
                ),
                Some(oid) => {
                    let valid_ids: Vec<String> = perm
                        .public
                        .options
                        .iter()
                        .filter_map(|o| {
                            o.get("optionId").and_then(|v| v.as_str()).map(String::from)
                        })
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
                }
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
                    let q_oid = select_allow_option_id(&qp.public.options)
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
        self.publish_inbox_updated("permission_resolved", session_id);
        Ok(Self::serialize_session(&st.record, Some(&live), Some(&st)))
    }

    async fn propagate_policy_to_children(&self, parent_session_id: &str, parent_policy: &str) {
        let descendants: Vec<String> = {
            let pc = self.parent_children.lock().await;
            let mut out = Vec::new();
            let mut visited = HashSet::new();
            visited.insert(parent_session_id.to_string());
            let mut queue = VecDeque::new();
            queue.push_back(parent_session_id.to_string());
            while let Some(cur) = queue.pop_front() {
                if let Some(children) = pc.get(&cur) {
                    for child in children {
                        if visited.insert(child.clone()) {
                            out.push(child.clone());
                            queue.push_back(child.clone());
                        }
                    }
                }
            }
            out
        };

        for child_sid in descendants {
            let child_live_opt = self.live.lock().await.get(&child_sid).cloned();
            if let Some(child_live) = child_live_opt {
                let mut cst = child_live.state.lock().await;
                let eff_child =
                    cap_permission_for_supervision_mode(&cst.record.supervision_mode, parent_policy);
                if cst.record.permission_policy != eff_child {
                    cst.record.permission_policy = eff_child.clone();
                    let _ = store::save_supervisor_session(&self.data_dir, &mut cst.record);
                    let _ = child_live.stream_tx.send(json!({
                        "type": "policy",
                        "permission_policy": eff_child,
                    }));
                }
            } else if let Ok(Some(mut crec)) =
                store::get_supervisor_session(&self.data_dir, &child_sid)
            {
                let eff_child =
                    cap_permission_for_supervision_mode(&crec.supervision_mode, parent_policy);
                if crec.permission_policy != eff_child {
                    crec.permission_policy = eff_child;
                    let _ = store::save_supervisor_session(&self.data_dir, &mut crec);
                }
            }
        }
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
            let serialized = {
                let mut st = live.state.lock().await;
                if st.record.supervision_mode.eq_ignore_ascii_case("triage")
                    && matches!(policy, "auto_workspace_edit" | "auto_all")
                {
                    return Err(SupervisorError::bad_request(
                        "只读 triage 模式禁止提升至写入或完全放行权限策略（最高允许 auto_safe_all）",
                    ));
                }
                st.record.permission_policy = policy.to_string();
                let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                let _ = live.stream_tx.send(json!({
                    "type": "policy",
                    "permission_policy": policy,
                }));
                Self::serialize_session(&st.record, Some(&live), Some(&st))
            };
            self.propagate_policy_to_children(session_id, policy).await;
            return Ok(serialized);
        }
        let Some(mut rec) = store::get_supervisor_session(&self.data_dir, session_id)
            .map_err(SupervisorError::internal)?
        else {
            return Err(SupervisorError::not_found(format!(
                "Supervisor session '{}' not found",
                session_id
            )));
        };
        if rec.supervision_mode.eq_ignore_ascii_case("triage")
            && matches!(policy, "auto_workspace_edit" | "auto_all")
        {
            return Err(SupervisorError::bad_request(
                "只读 triage 模式禁止提升至写入或完全放行权限策略（最高允许 auto_safe_all）",
            ));
        }
        rec.permission_policy = policy.to_string();
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;
        self.propagate_policy_to_children(session_id, policy).await;
        Ok(Self::serialize_session(&rec, None, None))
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
}
