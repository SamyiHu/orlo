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
use std::sync::{Arc, Weak};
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

pub(super) fn is_sensitive_text(text: &str) -> bool {
    let re = Regex::new(r#"(?i)(?:^|[\\/'"\s])(?:runs[\\/]|runtime\.db\b|local\.overrides\.json\b)"#)
        .expect("valid sensitive regex");
    re.is_match(text)
}

pub fn extract_bare_mcp_tool_name(title: &str) -> Option<String> {
    let t = title.trim();
    if t.is_empty() {
        return None;
    }
    let low = t.to_ascii_lowercase();
    let stripped = if let Some(rest) = low.strip_prefix("mcp tool ") {
        rest.trim()
    } else if let Some(rest) = low.strip_prefix("mcp:") {
        rest.trim()
    } else {
        low.as_str()
    };
    let head = stripped
        .split(|c: char| c.is_whitespace() || c == '(' || c == '{')
        .next()
        .unwrap_or("");
    let tail = head
        .rsplit("__")
        .next()
        .unwrap_or(head)
        .rsplit(|c: char| c == '/' || c == ':' || c == '.')
        .next()
        .unwrap_or(head)
        .trim();
    if tail.is_empty() {
        None
    } else {
        Some(tail.to_string())
    }
}

pub fn normalize_wf_tool_name(title: &str) -> Option<&'static str> {
    let t = title.trim();
    if t.is_empty() {
        return None;
    }
    let bare = extract_bare_mcp_tool_name(t);
    for &name in ALL_WF_TOOLS {
        if t == name
            || t.ends_with(&format!("__{}", name))
            || t.ends_with(&format!("/{}", name))
            || t.ends_with(&format!(":{}", name))
            || t.ends_with(&format!(" {}", name))
            || bare.as_deref() == Some(name)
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
    // Normalize known Orlo workspace tools first so ACP harnesses that tag all MCP calls
    // as generic "execute" still respect fine-grained read/edit/execute classification.
    if let Some(wf) = normalize_wf_tool_name(tool_title) {
        if matches!(wf, "orlo_batch_search" | "orlo_batch_read") || SAFE_WF_READ_TOOLS.contains(&wf)
        {
            return "read".to_string();
        }
        if wf == "orlo_batch_edit" {
            return "edit".to_string();
        }
        if wf == "orlo_run_checks" {
            return "execute".to_string();
        }
    }
    let k = raw_kind.trim().to_ascii_lowercase();
    if !k.is_empty() && k != "other" && k != "unknown" && k != "tool" {
        return k;
    }
    let low = tool_title.trim().to_ascii_lowercase();
    let tail_owned = extract_bare_mcp_tool_name(&low).unwrap_or_default();
    let tail_tok = tail_owned.as_str();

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

pub(super) fn extract_candidate_paths(raw_input: &Value) -> Vec<String> {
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
            Some("隐私模式提醒：该操作试图访问本地敏感运行目录或配置文件（runs/、runtime.db、local.overrides.json），请核实后再决定。".to_string()),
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

pub(super) fn extract_permission_target_preview(tool_title: &str, raw_input: &Value) -> Option<String> {
    if let Some(obj) = raw_input.as_object() {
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
    {
        return Some(trimmed.to_string());
    }
    None
}

fn strip_tool_invocation_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    for prefix in ["Run ", "run ", "Call ", "call ", "Invoke ", "invoke ", "Use ", "use "] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let r = rest.trim();
            if !r.is_empty() {
                return r;
            }
        }
    }
    trimmed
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
    let is_mcp = low.starts_with("mcp_") || low.contains("mcp");
    let obj = raw_input.as_object();
    let short_target = target_preview
        .map(short_path_tail)
        .unwrap_or_default();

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
    let is_mcp = low.starts_with("mcp_") || low.contains("mcp");
    let obj = raw_input.as_object();
    let short_target = target_preview.map(short_path_tail).unwrap_or_default();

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
    let target_preview = extract_permission_target_preview(tool_title, raw_input);
    let obj = raw_input.as_object();

    let explicit_summary = obj
        .and_then(|m| {
            extract_raw_input_str(
                m,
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
                ],
            )
            .map(String::from)
        })
        .or_else(|| tc_content.map(str::trim).filter(|s| !s.is_empty()).map(String::from));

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

impl SupervisorManager {
    pub(super) fn resolve_sandboxed_path(&self, cwd: &str, raw_path: &str) -> Result<PathBuf, String> {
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
            crate::privacy::record_privacy_block(
                &self.data_dir,
                "文件沙箱",
                "敏感路径",
                &format!("阻止读取敏感路径 {}", short_path_tail(raw_path)),
            );
            return Err("Access denied by Privacy Gate (sensitive path)".to_string());
        }
        Ok(canon)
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
