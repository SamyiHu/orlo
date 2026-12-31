//! ACP JSON-RPC notification/request stream normalization, workspace snapshots, and DSH cache usage enrichment.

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

pub(super) fn extract_chunk_text(update: &Value) -> String {
    update
        .get("content")
        .filter(|c| c.get("type").and_then(|t| t.as_str()) == Some("text"))
        .and_then(|c| c.get("text"))
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string()
}

pub(super) fn extract_tool_result_text(update: &Value) -> String {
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
pub(super) struct ReadFileFingerprint {
    pub(super) mtime_ns: u128,
    pub(super) byte_len: u64,
    pub(super) line_count: usize,
    pub(super) turn_index: u32,
    pub(super) hit_count: u32,
}

pub(super) fn is_snapshot_ignored_name(name: &str) -> bool {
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

pub(super) fn detect_git_branch(cwd: &Path) -> Option<String> {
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

pub(super) fn parse_git_head_branch(head: &str) -> Option<String> {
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

pub(super) fn read_bounded_text(path: &Path, max_bytes: usize) -> Option<String> {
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

pub(super) fn short_path_tail(raw: &str) -> String {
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

pub(super) fn summarize_handoff_tool_event(payload: &Value) -> (String, String) {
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

pub(super) fn flush_handoff_tools(pending: &mut Vec<(String, String)>, items: &mut Vec<(String, String)>) {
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

pub(super) fn extract_u64_keys(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<u64> {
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

pub(super) fn extract_nested_cache_read(obj: &serde_json::Map<String, Value>) -> Option<u64> {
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
            "cachedContentTokenCount",
            "cached_content_token_count",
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

pub(super) fn has_explicit_split_cache_keys(obj: &serde_json::Map<String, Value>) -> bool {
    let has_inclusive_prompt_key = [
        "prompt_tokens",
        "promptTokens",
        "prompt_tokens_details",
        "promptTokensDetails",
    ]
    .iter()
    .any(|k| obj.contains_key(*k));
    if has_inclusive_prompt_key {
        return false;
    }
    [
        "cachedReadTokens",
        "cacheReadTokens",
        "cacheReadInputTokens",
        "cached_read_tokens",
        "cache_read_input_tokens",
        "cacheCreationInputTokens",
        "cachedWriteTokens",
        "cacheWriteTokens",
    ]
    .iter()
    .any(|k| obj.contains_key(*k))
}

pub(super) fn infer_input_excludes_cache(
    in_tok: u64,
    cache_read: u64,
    cache_write: u64,
    out_tok: Option<u64>,
    thought_tok: Option<u64>,
    total_tok: Option<u64>,
    split_cache_keys: bool,
) -> bool {
    if cache_read == 0 && cache_write == 0 {
        return false;
    }
    if cache_read > in_tok {
        return true;
    }
    if let Some(tot) = total_tok.filter(|&t| t > 0) {
        let out = out_tok.unwrap_or(0);
        let th = thought_tok.unwrap_or(0);
        let diff_incl = in_tok
            .saturating_add(out)
            .abs_diff(tot)
            .min(in_tok.saturating_add(out).saturating_add(th).abs_diff(tot));
        let add_in = in_tok.saturating_add(cache_read).saturating_add(cache_write);
        let diff_excl = add_in
            .saturating_add(out)
            .abs_diff(tot)
            .min(add_in.saturating_add(out).saturating_add(th).abs_diff(tot));
        return diff_excl < diff_incl;
    }
    split_cache_keys
}

pub(super) fn compute_cache_hit_pct(input: u64, cache_read: u64, cache_write: u64) -> Option<f64> {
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
pub(crate) fn estimate_chunk_tokens(text: &str) -> f64 {
    if text.is_empty() {
        return 0.0;
    }
    let mut cjk: f64 = 0.0;
    let mut other: f64 = 0.0;
    for ch in text.chars() {
        let code = ch as u32;
        if (0x4E00..=0x9FFF).contains(&code)
            || (0x3400..=0x4DBF).contains(&code)
            || (0x3000..=0x303F).contains(&code)
            || (0xFF00..=0xFFEF).contains(&code)
        {
            cjk += 1.0;
        } else {
            other += 1.0;
        }
    }
    cjk * 0.78 + other / 4.0
}

pub(crate) const MAX_STREAM_INTERVAL_GAP_SECS: f64 = 2.5;
pub(crate) const MIN_MID_MSG_STALL_GAP_SECS: f64 = 5.0;

fn is_terminal_tool_status(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "completed" | "failed" | "error" | "cancelled" | "canceled" | "denied" | "rejected"
    )
}

/// Measures effective token generation throughput (`t/s`) per LLM step:
/// - Includes silent reasoning / tool-call JSON generation inside active LLM steps
/// - Excludes tool execution waits, human permission approval waits, per-step TTFT (bounded),
///   and genuine mid-message network stalls (`> 5s`)
/// - Keeps fencepost-safe interval-only fallback metrics (Chunk 1 never inflates numerator)
#[derive(Debug, Clone, Default)]
pub(crate) struct ActiveStreamSpeedMeter {
    llm_step_started_at: Option<Instant>,
    first_chunk_in_step_at: Option<Instant>,
    first_chunk_tokens_est: f64,
    step_tokens_est: f64,
    step_chunk_count: u32,
    last_thought_in_step_at: Option<Instant>,
    first_msg_in_step_at: Option<Instant>,
    last_msg_in_step_at: Option<Instant>,
    first_msg_tokens_est: f64,
    step_msg_tokens_est: f64,
    step_msg_chunks: u32,
    step_msg_gaps: Vec<f64>,
    active_tools: HashSet<String>,
    in_permission_wait: bool,
    had_tool_activity: bool,
    llm_gen_secs: f64,
    pure_stream_decode_secs: f64,
    /// Wall-clock seconds of visible-message windows whose token rate is directly observable.
    msg_rate_secs: f64,
    /// Estimated visible tokens generated inside `msg_rate_secs` windows.
    msg_rate_est: f64,
    /// Estimated visible tokens across all streamed message chunks of the turn.
    msg_est_total: f64,
    first_turn_thought_tokens_est: f64,
    step_stall_secs: f64,
    last_chunk_at: Option<Instant>,
    last_chunk_is_thought: bool,
    stream_interval_secs: f64,
    stream_interval_tokens: f64,
    pub(crate) thought_tokens_est: f64,
    pub(crate) msg_tokens_est: f64,
    pub(crate) thought_chunk_count: u32,
    pub(crate) chunk_count: u32,
}

impl ActiveStreamSpeedMeter {
    pub(crate) fn start_turn_at(&mut self, now: Instant) {
        self.reset();
        self.llm_step_started_at = Some(now);
    }

    pub(crate) fn record_chunk_at(&mut self, text: &str, is_thought: bool, now: Instant) {
        if text.is_empty() {
            return;
        }
        // Whenever tokens arrive on the stream, the LLM is actively generating even if
        // an async/background ACP tool remains `in_progress` in `active_tools`.
        if self.llm_step_started_at.is_none() {
            self.in_permission_wait = false;
            self.llm_step_started_at = Some(now);
        }
        let est = estimate_chunk_tokens(text);
        if self.first_chunk_in_step_at.is_none() {
            self.first_chunk_in_step_at = Some(now);
            self.first_chunk_tokens_est = est;
        }
        self.step_tokens_est += est;
        self.step_chunk_count += 1;
        if is_thought {
            if self.thought_chunk_count == 0 {
                self.first_turn_thought_tokens_est = est;
            }
            self.last_thought_in_step_at = Some(now);
            self.thought_tokens_est += est;
            self.thought_chunk_count += 1;
        } else {
            if self.first_msg_in_step_at.is_none() {
                self.first_msg_in_step_at = Some(now);
                self.first_msg_tokens_est = est;
            }
            if let Some(prev_msg) = self.last_msg_in_step_at {
                self.step_msg_gaps
                    .push(now.saturating_duration_since(prev_msg).as_secs_f64());
            }
            self.last_msg_in_step_at = Some(now);
            self.step_msg_tokens_est += est;
            self.step_msg_chunks += 1;
            self.msg_tokens_est += est;
        }
        if let Some(prev) = self.last_chunk_at {
            let gap = now.saturating_duration_since(prev).as_secs_f64();
            if gap <= MAX_STREAM_INTERVAL_GAP_SECS {
                self.stream_interval_secs += gap;
                self.stream_interval_tokens += est;
            } else if !is_thought
                && !self.last_chunk_is_thought
                && gap > MIN_MID_MSG_STALL_GAP_SECS
            {
                self.step_stall_secs += gap - 1.0;
            }
        }
        self.last_chunk_at = Some(now);
        self.last_chunk_is_thought = is_thought;
        self.chunk_count += 1;
    }

    fn close_llm_step_at(&mut self, now: Instant, ended_by_tool: bool) {
        let first_opt = self.first_chunk_in_step_at.take();
        let last_opt = self.last_chunk_at.take();
        let last_th_opt = self.last_thought_in_step_at.take();
        let first_msg_opt = self.first_msg_in_step_at.take();
        let last_msg_opt = self.last_msg_in_step_at.take();
        let first_msg_est = std::mem::take(&mut self.first_msg_tokens_est);
        let step_msg_est = std::mem::take(&mut self.step_msg_tokens_est);
        let step_msg_chunks = std::mem::take(&mut self.step_msg_chunks);
        let mut step_msg_gaps = std::mem::take(&mut self.step_msg_gaps);
        let stall = std::mem::take(&mut self.step_stall_secs);
        let step_est = std::mem::take(&mut self.step_tokens_est);
        let first_est = std::mem::take(&mut self.first_chunk_tokens_est);
        let step_chunks = std::mem::take(&mut self.step_chunk_count);

        if ended_by_tool {
            self.had_tool_activity = true;
        }

        if let Some(started) = self.llm_step_started_at.take() {
            let raw_wall = now.saturating_duration_since(started).as_secs_f64();
            let ttft = if let Some(first) = first_opt {
                first.saturating_duration_since(started).as_secs_f64().min(1.2)
            } else {
                (raw_wall * 0.2).min(1.0)
            };
            self.llm_gen_secs += (raw_wall - ttft - stall).max(0.0);

            if let (Some(first), Some(last)) = (first_opt, last_opt) {
                let span = (last.saturating_duration_since(first).as_secs_f64() - stall).max(0.0);
                let step_decode = if step_chunks >= 2 && span > 0.01 && step_est > first_est {
                    let scale = (step_est / (step_est - first_est)).clamp(1.0, 1.45);
                    span * scale
                } else {
                    0.0
                };
                // Only count post-last-chunk tail when a tool call immediately follows
                // (silent tool-call JSON generation). At turn end (`!ended_by_tool`),
                // `now - last` is pure RPC teardown / usage flush latency and must be excluded.
                let tool_tail = if ended_by_tool {
                    now.saturating_duration_since(last).as_secs_f64().min(45.0)
                } else {
                    0.0
                };
                self.pure_stream_decode_secs += step_decode + tool_tail;
            }

            if let (Some(first_msg), Some(last_msg)) = (first_msg_opt, last_msg_opt) {
                self.msg_est_total += step_msg_est;
                step_msg_gaps.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let median_gap = step_msg_gaps
                    .get(step_msg_gaps.len() / 2)
                    .copied()
                    .unwrap_or(0.0);
                let span = (last_msg.saturating_duration_since(first_msg).as_secs_f64() - stall)
                    .max(0.0);
                if step_msg_chunks >= 3
                    && median_gap > 0.02
                    && span >= 0.15
                    && step_msg_est > first_msg_est
                {
                    // Real incremental streaming: fencepost-safe chunk-interval window
                    // (Chunk 1 only anchors the clock; its tokens are excluded from the window).
                    self.msg_rate_secs += span;
                    self.msg_rate_est += step_msg_est - first_msg_est;
                } else if let Some(last_th) = last_th_opt {
                    // Too few chunks to measure intervals: anchor on the preceding thought chunk
                    // only when the message starts essentially immediately after it (<=250ms),
                    // otherwise the gap contains silent thinking / summary latency.
                    if first_msg >= last_th {
                        let gap = first_msg.saturating_duration_since(last_th).as_secs_f64();
                        let window = (last_msg.saturating_duration_since(last_th).as_secs_f64()
                            - stall)
                            .max(0.0);
                        if gap <= 0.25 && window >= 0.18 {
                            self.msg_rate_secs += window;
                            self.msg_rate_est += step_msg_est;
                        }
                    }
                }
            }
        }
    }

    pub(crate) fn on_tool_start_at(&mut self, tool_call_id: &str, status: &str, now: Instant) {
        if is_terminal_tool_status(status) {
            self.close_llm_step_at(now, true);
            if !tool_call_id.is_empty() {
                self.active_tools.remove(tool_call_id);
            }
            if self.active_tools.is_empty()
                && !self.in_permission_wait
                && self.llm_step_started_at.is_none()
            {
                self.llm_step_started_at = Some(now);
            }
            return;
        }
        self.close_llm_step_at(now, true);
        if !tool_call_id.is_empty() {
            self.active_tools.insert(tool_call_id.to_string());
        }
    }

    pub(crate) fn on_tool_update_at(&mut self, tool_call_id: &str, status: &str, now: Instant) {
        if is_terminal_tool_status(status) {
            if !tool_call_id.is_empty() {
                self.active_tools.remove(tool_call_id);
            }
            if self.active_tools.is_empty()
                && !self.in_permission_wait
                && self.llm_step_started_at.is_none()
            {
                self.llm_step_started_at = Some(now);
            }
        } else {
            self.close_llm_step_at(now, true);
            if !tool_call_id.is_empty() {
                self.active_tools.insert(tool_call_id.to_string());
            }
        }
    }

    pub(crate) fn on_permission_start_at(&mut self, now: Instant) {
        self.close_llm_step_at(now, true);
        self.in_permission_wait = true;
    }

    pub(crate) fn on_permission_end_at(&mut self, now: Instant) {
        self.in_permission_wait = false;
        if self.active_tools.is_empty() && self.llm_step_started_at.is_none() {
            self.llm_step_started_at = Some(now);
        }
    }

    pub(crate) fn reset(&mut self) {
        *self = Self::default();
    }

    pub(crate) fn total_streamed_est(&self) -> f64 {
        self.thought_tokens_est + self.msg_tokens_est
    }

    pub(crate) fn effective_output_tokens(
        &self,
        reported_out: Option<u64>,
        reported_thought: Option<u64>,
        thought_included_in_out: bool,
        reported_in: Option<u64>,
        reported_total: Option<u64>,
    ) -> u64 {
        let streamed_total = self.total_streamed_est().round().max(0.0) as u64;
        let streamed_thought = self.thought_tokens_est.round().max(0.0) as u64;
        match (reported_out, reported_thought) {
            (Some(o), Some(th)) if o > 0 || th > 0 => {
                if thought_included_in_out {
                    o
                } else if let (Some(i), Some(tot)) = (reported_in, reported_total.filter(|&t| t > 0)) {
                    let diff_incl = i.saturating_add(o).abs_diff(tot);
                    let diff_sep = i.saturating_add(o).saturating_add(th).abs_diff(tot);
                    let tol = (tot / 20).max(16);
                    if diff_sep < diff_incl && diff_sep <= tol {
                        o.saturating_add(th)
                    } else if diff_incl < diff_sep && diff_incl <= tol {
                        o
                    } else if o < th
                        || (streamed_total > 0 && (o as f64) < (streamed_total as f64) * 0.78)
                    {
                        o.saturating_add(th)
                    } else {
                        o.max(th)
                    }
                } else if o < th
                    || (streamed_total > 0 && (o as f64) < (streamed_total as f64) * 0.78)
                {
                    o.saturating_add(th)
                } else {
                    o.max(th)
                }
            }
            (Some(o), None) if o > 0 => {
                if streamed_thought >= 20 && (o as f64) < (streamed_total as f64) * 0.72 {
                    o.saturating_add(streamed_thought)
                } else {
                    o
                }
            }
            (None, Some(th)) if th > 0 => {
                th.saturating_add(self.msg_tokens_est.round().max(0.0) as u64)
            }
            _ => streamed_total,
        }
    }

    #[cfg(test)]
    pub(crate) fn finalize_tps_at(
        &mut self,
        reported_effective_tokens: Option<u64>,
        now: Instant,
    ) -> Option<f64> {
        self.finalize_tps_with_breakdown_at(reported_effective_tokens, None, now)
    }

    pub(crate) fn finalize_tps_with_breakdown_at(
        &mut self,
        reported_effective_tokens: Option<u64>,
        reported_thought_tokens: Option<u64>,
        now: Instant,
    ) -> Option<f64> {
        self.close_llm_step_at(now, false);
        if let Some(tok) = reported_effective_tokens.filter(|&t| t >= 4) {
            let rep_th = reported_thought_tokens.unwrap_or(0);
            let avg_th_chunk = if self.thought_chunk_count > 0 {
                self.thought_tokens_est / (self.thought_chunk_count as f64)
            } else {
                0.0
            };
            let has_silent_or_buffered_thought = rep_th > 0
                && (self.thought_chunk_count == 0
                    || self.first_turn_thought_tokens_est >= 18.0
                    || avg_th_chunk >= 20.0
                    || (rep_th as f64) > (self.thought_tokens_est * 1.35).max(self.thought_tokens_est + 16.0));

            if has_silent_or_buffered_thought && !self.had_tool_activity {
                let visible_tok = tok.saturating_sub(rep_th);
                // Primary: observable visible-message decode window, scaled from estimated to
                // provider-reported visible tokens (thought is hidden/summarized, so only the
                // visible channel exposes true per-token timing). Matches the live UI meter.
                if visible_tok >= 12
                    && self.msg_rate_secs >= 0.15
                    && self.msg_rate_est > 0.0
                    && self.msg_est_total > 0.0
                {
                    let frac = (self.msg_rate_est / self.msg_est_total).clamp(0.05, 1.0);
                    let window_tok = ((visible_tok as f64) * frac).round();
                    if window_tok >= 8.0 {
                        return compute_tokens_per_sec(window_tok as u64, self.msg_rate_secs);
                    }
                }
                // Hidden/summarized thinking with no observable visible decode window
                // (single packet, burst-flushed chunks, or summary-only timing): any wall-clock
                // ratio would mix in silent thinking / prefill / summary latency. Report nothing
                // so the last trustworthy reading is kept instead of a fake 13.9 or 35 t/s.
                return None;
            }

            let streamed_est = self.total_streamed_est();
            // Distinguish live-streamed replies (where `started -> first_chunk` is pure prefill TTFT
            // and `last_chunk -> turn_end` is RPC teardown) from buffered / silent-tool generation
            // where the bulk of reported tokens were generated without intermediate chunks.
            let has_unstreamed_bulk =
                (tok as f64) > (streamed_est * 1.65).max(streamed_est + 36.0);
            if !has_unstreamed_bulk {
                let denom = self.pure_stream_decode_secs.max(self.stream_interval_secs);
                if denom < 0.15 {
                    return None;
                }
                return compute_tokens_per_sec(tok, denom);
            }
            let denom = self
                .llm_gen_secs
                .max(self.pure_stream_decode_secs)
                .max(self.stream_interval_secs);
            if denom < 0.25 {
                return None;
            }
            return compute_tokens_per_sec(tok, denom);
        }
        if self.stream_interval_secs < 0.4 || self.stream_interval_tokens < 8.0 {
            return None;
        }
        compute_tokens_per_sec(
            self.stream_interval_tokens.round() as u64,
            self.stream_interval_secs,
        )
    }
}

pub(crate) fn compute_tokens_per_sec(output_tokens: u64, duration_secs: f64) -> Option<f64> {
    if output_tokens == 0 || !duration_secs.is_finite() || duration_secs <= 0.05 {
        return None;
    }
    let raw = (output_tokens as f64) / duration_secs.max(0.12);
    if !raw.is_finite() || raw <= 0.0 {
        return None;
    }
    let clamped = raw.clamp(0.1, 2000.0);
    Some((clamped * 10.0).round() / 10.0)
}

#[cfg(test)]
pub(crate) fn merge_acp_usage(
    next: &mut serde_json::Map<String, Value>,
    raw: &Value,
    is_turn_result: bool,
) -> bool {
    merge_acp_usage_with_step_delta(next, raw, is_turn_result, &mut None)
}

pub(crate) fn merge_acp_usage_with_step_delta(
    next: &mut serde_json::Map<String, Value>,
    raw: &Value,
    is_turn_result: bool,
    prev_turn_snap: &mut Option<(u64, u64, u64)>,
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
    if let Some(auto_thr) = extract_u64_keys(
        obj,
        &[
            "autoCompactThreshold",
            "auto_compact_threshold",
            "compactionThreshold",
            "compaction_threshold",
        ],
    ) {
        if auto_thr > 0 {
            next.insert("auto_compact_threshold".to_string(), json!(auto_thr));
            changed = true;
        }
    }
    if let Some(auto_flag) = obj
        .get("compactsAutomatically")
        .or_else(|| obj.get("compacts_automatically"))
        .and_then(|v| v.as_bool())
    {
        next.insert("compacts_automatically".to_string(), json!(auto_flag));
        changed = true;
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
    let direct_thought_tok = extract_u64_keys(
        obj,
        &["thoughtTokens", "thought_tokens", "thoughtsTokenCount", "reasoningTokens", "reasoning_tokens"],
    );
    let nested_thought_tok = obj
        .get("completion_tokens_details")
        .or_else(|| obj.get("output_tokens_details"))
        .and_then(|v| v.as_object())
        .and_then(|d| extract_u64_keys(d, &["reasoning_tokens", "reasoningTokens", "thought_tokens"]));
    let thought_tok = direct_thought_tok.or(nested_thought_tok);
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

    let split_cache_keys = has_explicit_split_cache_keys(obj);
    let norm_in_pair = in_tok.map(|in_val| {
        let cr = cache_read.unwrap_or(0);
        let cw = cache_write.unwrap_or(0);
        let excludes_cache = infer_input_excludes_cache(
            in_val,
            cr,
            cw,
            out_tok,
            thought_tok,
            total_tok,
            split_cache_keys,
        );
        let norm_total_in = if excludes_cache {
            in_val.saturating_add(cr).saturating_add(cw)
        } else {
            in_val
        };
        let norm_uncached_in = if excludes_cache {
            in_val
        } else {
            in_val.saturating_sub(cr).saturating_sub(cw)
        };
        (norm_total_in, norm_uncached_in)
    });

    let thought_included_in_out = if direct_thought_tok.is_none() && nested_thought_tok.is_some() {
        true
    } else if let (Some((norm_total_in, _)), Some(o), Some(th), Some(tot)) = (
        norm_in_pair,
        out_tok,
        thought_tok.filter(|&t| t > 0),
        total_tok.filter(|&t| t > 0),
    ) {
        let diff_incl = norm_total_in.saturating_add(o).abs_diff(tot);
        let diff_sep = norm_total_in.saturating_add(o).saturating_add(th).abs_diff(tot);
        let tol = (tot / 50).max(8);
        diff_incl < diff_sep && diff_incl <= tol
    } else {
        false
    };

    if is_turn_result {
        if let Some((norm_total_in, norm_uncached_in)) = norm_in_pair {
            let existing_cum_in = next
                .get("cum_input_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0);
            let existing_cum_cr = next
                .get("cum_cache_read_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0);
            let existing_cum_cw = next
                .get("cum_cache_write_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0);
            // Repair legacy pre-normalization cumulative rows where cum_input omitted cached tokens.
            let repaired_base_in = if existing_cum_cr > existing_cum_in {
                existing_cum_in
                    .saturating_add(existing_cum_cr)
                    .saturating_add(existing_cum_cw)
            } else {
                existing_cum_in
            };
            let cum_in = repaired_base_in.saturating_add(norm_total_in);
            let cum_uncached = next
                .get("cum_uncached_input_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(if existing_cum_cr > existing_cum_in {
                    existing_cum_in
                } else {
                    repaired_base_in
                        .saturating_sub(existing_cum_cr)
                        .saturating_sub(existing_cum_cw)
                })
                .saturating_add(norm_uncached_in);
            next.insert("last_turn_input_tokens".to_string(), json!(norm_total_in));
            next.insert(
                "last_turn_uncached_input_tokens".to_string(),
                json!(norm_uncached_in),
            );
            next.insert("cum_input_tokens".to_string(), json!(cum_in));
            next.insert("input_tokens".to_string(), json!(cum_in));
            next.insert("cum_uncached_input_tokens".to_string(), json!(cum_uncached));
            next.insert("uncached_input_tokens".to_string(), json!(cum_uncached));
            changed = true;
        }
        if let Some(v) = out_tok {
            let cum = next
                .get("cum_output_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("last_turn_output_tokens".to_string(), json!(v));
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
                .get("cum_thought_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("last_turn_thought_tokens".to_string(), json!(v));
            next.insert(
                "last_turn_thought_included_in_output".to_string(),
                json!(thought_included_in_out),
            );
            next.insert(
                "thought_included_in_output".to_string(),
                json!(thought_included_in_out),
            );
            next.insert("cum_thought_tokens".to_string(), json!(cum));
            next.insert("thought_tokens".to_string(), json!(cum));
            changed = true;
        }
        if let Some(v) = total_tok {
            let cum = next
                .get("cum_total_tokens")
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .saturating_add(v);
            next.insert("last_turn_total_tokens".to_string(), json!(v));
            next.insert("cum_total_tokens".to_string(), json!(cum));
            next.insert("total_tokens".to_string(), json!(cum));
            changed = true;
        }
    } else {
        let has_cum_history = next.get("cum_input_tokens").is_some();
        if let Some((norm_total_in, norm_uncached_in)) = norm_in_pair {
            next.insert("last_turn_input_tokens".to_string(), json!(norm_total_in));
            next.insert(
                "last_turn_uncached_input_tokens".to_string(),
                json!(norm_uncached_in),
            );
            if !has_cum_history {
                next.insert("input_tokens".to_string(), json!(norm_total_in));
                next.insert("uncached_input_tokens".to_string(), json!(norm_uncached_in));
            }
            changed = true;
        }
        if let Some(v) = out_tok {
            next.insert("last_turn_output_tokens".to_string(), json!(v));
            if !has_cum_history {
                next.insert("output_tokens".to_string(), json!(v));
            }
            changed = true;
        }
        if let Some(v) = cache_read {
            next.insert("last_turn_cache_read_tokens".to_string(), json!(v));
            if !has_cum_history {
                next.insert("cache_read_tokens".to_string(), json!(v));
                next.insert("cached_tokens".to_string(), json!(v));
            }
            changed = true;
        }
        if let Some(v) = cache_write {
            next.insert("last_turn_cache_write_tokens".to_string(), json!(v));
            if !has_cum_history {
                next.insert("cache_write_tokens".to_string(), json!(v));
            }
            changed = true;
        }
        if let Some(v) = thought_tok {
            next.insert("last_turn_thought_tokens".to_string(), json!(v));
            next.insert(
                "last_turn_thought_included_in_output".to_string(),
                json!(thought_included_in_out),
            );
            if !has_cum_history {
                next.insert("thought_tokens".to_string(), json!(v));
                next.insert(
                    "thought_included_in_output".to_string(),
                    json!(thought_included_in_out),
                );
            }
            changed = true;
        }
        if let Some(v) = total_tok {
            if !has_cum_history {
                next.insert("total_tokens".to_string(), json!(v));
            }
            changed = true;
        }
    }

    // Track per-step cache delta for turn-cumulative providers (e.g. Gemini/ACP turnUsage).
    if let (Some((norm_total_in, norm_uncached_in)), Some(cr)) = (norm_in_pair, cache_read) {
        let cw = cache_write.unwrap_or(0);
        let step_tuple = match *prev_turn_snap {
            Some((p_in, p_cr, p_cw)) if norm_total_in == p_in && cr == p_cr && cw == p_cw => None,
            Some((p_in, p_cr, p_cw)) if norm_total_in > p_in && cr >= p_cr && cw >= p_cw => {
                let d_in = norm_total_in - p_in;
                let d_cr = cr - p_cr;
                let d_cw = cw - p_cw;
                let d_uncached = d_in.saturating_sub(d_cr).saturating_sub(d_cw);
                Some((d_in, d_cr, d_cw, d_uncached))
            }
            _ => Some((norm_total_in, cr, cw, norm_uncached_in)),
        };
        if let Some((s_in, s_cr, s_cw, s_uncached)) = step_tuple {
            next.insert("last_step_input_tokens".to_string(), json!(s_in));
            next.insert("last_step_cache_read_tokens".to_string(), json!(s_cr));
            next.insert("last_step_cache_write_tokens".to_string(), json!(s_cw));
            next.insert("last_step_uncached_input_tokens".to_string(), json!(s_uncached));
            if let Some(spct) = compute_cache_hit_pct(s_in, s_cr, s_cw) {
                next.insert("last_step_cache_hit_pct".to_string(), json!(spct));
                // Consecutive low-hit steps: implicit caches (Gemini/OpenAI/DeepSeek) are
                // best-effort, so a single-step miss is normal; only sustained lows signal invalidation.
                let prev_streak = next
                    .get("cache_low_streak")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let streak = if spct < 40.0 { prev_streak.saturating_add(1) } else { 0 };
                next.insert("cache_low_streak".to_string(), json!(streak));
            }
            let prev_steps = next
                .get("usage_step_count")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            next.insert("usage_step_count".to_string(), json!(prev_steps.saturating_add(1)));
            *prev_turn_snap = Some((norm_total_in, cr, cw));
            changed = true;
        }
    } else if is_turn_result
        && (norm_in_pair.is_some() || out_tok.is_some())
        && next
            .get("usage_step_count")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            == 0
    {
        next.insert("usage_step_count".to_string(), json!(1));
        changed = true;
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

pub(crate) fn effective_context_used(usage: &Value) -> Option<(u64, &'static str)> {
    let obj = usage.as_object()?;
    if let Some(u) = obj.get("used").and_then(|v| v.as_u64()).filter(|&n| n > 0) {
        return Some((u, "engine"));
    }
    if let Some(u) = obj
        .get("last_step_input_tokens")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
    {
        return Some((u, "api_step"));
    }
    if let Some(u) = obj
        .get("last_turn_input_tokens")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
    {
        return Some((u, "api_turn"));
    }
    None
}

/// Returns `(inferred_context_window, inferred_auto_compact_threshold)` when recognizable
/// from model name / provider. Returns `(None, None)` for unknown models rather than inventing
/// an inaccurate denominator.
pub(crate) fn infer_model_context_window_and_compact(
    model_name: Option<&str>,
    provider_id: &str,
) -> (Option<u64>, Option<u64>) {
    let m = model_name.unwrap_or("").trim().to_ascii_lowercase();
    let p = provider_id.trim().to_ascii_lowercase();
    let key = format!("{} {}", m, p);
    if key.contains("gemini")
        || key.contains("neon")
        || key.contains("carbon")
        || key.contains("hydrogen")
        || key.contains("helium")
        || p.contains("agy")
    {
        let compact_hint = if p.contains("agy") {
            Some(500_000)
        } else {
            None
        };
        return (Some(1_048_576), compact_hint);
    }
    if key.contains("claude")
        || key.contains("sonnet")
        || key.contains("opus")
        || key.contains("haiku")
    {
        if key.contains("1m") {
            return (Some(1_000_000), Some(800_000));
        }
        return (Some(200_000), Some(160_000));
    }
    if key.contains("deepseek") || p.contains("dsh") {
        return (Some(128_000), None);
    }
    if key.contains("glm-5") || key.contains("glm-4.5") || key.contains("glm-4") {
        return (Some(128_000), None);
    }
    if key.contains("gpt-4.1") {
        return (Some(1_000_000), None);
    }
    if key.contains("gpt-5") {
        return (Some(400_000), None);
    }
    if key.contains("gpt-4o") || key.contains("gpt-4") {
        return (Some(128_000), None);
    }
    if key.contains("o3") || key.contains("o4") || key.contains("o1") || p.contains("codex") {
        return (Some(200_000), None);
    }
    if key.contains("kimi-k2") || key.contains("qwen3") {
        return (Some(256_000), None);
    }
    if key.contains("qwen") || key.contains("kimi") || key.contains("minimax") {
        return (Some(128_000), None);
    }
    (None, None)
}

/// Detects an unannounced native auto-compaction / truncation when real context usage
/// abruptly drops by >= 35% and >= 20K tokens from a peak >= 40K tokens without an explicit
/// compaction event.
pub(crate) fn detect_silent_compaction_drop(prev_peak: u64, new_ctx: u64) -> Option<(u64, u64)> {
    if prev_peak < 40_000 || new_ctx == 0 {
        return None;
    }
    let drop = prev_peak.saturating_sub(new_ctx);
    if drop >= 20_000 && (new_ctx as f64) <= (prev_peak as f64) * 0.65 {
        Some((prev_peak, new_ctx))
    } else {
        None
    }
}

/// Unified post-usage compaction reconciliation shared by `usage_update`, `turn_end`,
/// and delayed DSH `session_projcache` enrichment:
/// 1. Clears transient `compacted: true` and backfills `last_compacted_after_tokens` once
///    the first real post-compaction usage arrives (preventing a duplicate `detected_drop`).
/// 2. Otherwise detects unannounced silent auto-compaction drops (>=35% & >=20K from >=40K peak)
///    and updates `last_context_peak_tokens`.
pub(super) fn reconcile_post_usage_compaction(
    next: &mut serde_json::Map<String, Value>,
    st: &mut LiveSessionState,
) -> Option<(u64, u64)> {
    let (cur_ctx, _) = effective_context_used(&Value::Object(next.clone()))?;
    if st.native_compacting {
        return None;
    }
    if next.get("compacted").and_then(|v| v.as_bool()) == Some(true) {
        next.remove("compacted");
        if next.get("last_compacted_after_tokens").is_none() {
            next.insert("last_compacted_after_tokens".to_string(), json!(cur_ctx));
        }
        st.last_context_peak_tokens = cur_ctx;
        return None;
    }
    if let Some((prev_peak, after_ctx)) =
        detect_silent_compaction_drop(st.last_context_peak_tokens, cur_ctx)
    {
        let prev_cnt = next
            .get("compaction_count")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        next.insert("compaction_count".to_string(), json!(prev_cnt + 1));
        next.insert("last_compacted_before_tokens".to_string(), json!(prev_peak));
        next.insert("last_compacted_after_tokens".to_string(), json!(after_ctx));
        next.insert("last_compacted_source".to_string(), json!("detected_drop"));
        st.last_context_peak_tokens = after_ctx;
        return Some((prev_peak, after_ctx));
    }
    st.last_context_peak_tokens = st.last_context_peak_tokens.max(cur_ctx);
    None
}

pub(super) fn is_dsh_provider(provider_id: &str) -> bool {
    provider_id.to_ascii_lowercase().contains("dsh")
}

pub(super) fn is_safe_session_filename(acp_session_id: &str) -> bool {
    let s = acp_session_id.trim();
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(super) fn dsh_projcache_session_path(acp_session_id: &str) -> Option<PathBuf> {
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

pub(super) fn enrich_dsh_projcache_usage_from_path(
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
    if total_in == 0 && out_tok == 0 {
        return false;
    }

    // Preserve monotonic thread-wide cumulative totals across semantic rebuilds where a
    // brand-new DSH ACP session starts its own `session_projcache` totals from zero.
    let base_uncached = next
        .get("_cum_base_uncached_input_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let base_cr = next
        .get("_cum_base_cache_read_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let base_cw = next
        .get("_cum_base_cache_write_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let base_in = next
        .get("_cum_base_input_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let base_out = next
        .get("_cum_base_output_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let eff_uncached = base_uncached.saturating_add(uncached_in);
    let eff_cr = base_cr.saturating_add(cache_read);
    let eff_cw = base_cw.saturating_add(cache_write);
    let eff_in = base_in.saturating_add(total_in);
    let eff_out = base_out.saturating_add(out_tok);
    let eff_all = eff_in.saturating_add(eff_out);

    next.insert("uncached_input_tokens".to_string(), json!(eff_uncached));
    next.insert("cum_uncached_input_tokens".to_string(), json!(eff_uncached));
    next.insert("cum_input_tokens".to_string(), json!(eff_in));
    next.insert("input_tokens".to_string(), json!(eff_in));
    next.insert("cum_cache_read_tokens".to_string(), json!(eff_cr));
    next.insert("cache_read_tokens".to_string(), json!(eff_cr));
    next.insert("cached_tokens".to_string(), json!(eff_cr));
    next.insert("cum_cache_write_tokens".to_string(), json!(eff_cw));
    next.insert("cache_write_tokens".to_string(), json!(eff_cw));
    next.insert("cum_output_tokens".to_string(), json!(eff_out));
    next.insert("output_tokens".to_string(), json!(eff_out));
    next.insert("cum_total_tokens".to_string(), json!(eff_all));
    next.insert("total_tokens".to_string(), json!(eff_all));

    if let Some(pct) = compute_cache_hit_pct(eff_in, eff_cr, eff_cw) {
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
            next.insert("last_turn_uncached_input_tokens".to_string(), json!(l_uncached));
            next.insert("last_turn_cache_read_tokens".to_string(), json!(l_cr));
            next.insert("last_turn_cache_write_tokens".to_string(), json!(l_cw));
            next.insert("last_step_input_tokens".to_string(), json!(l_in));
            next.insert("last_step_uncached_input_tokens".to_string(), json!(l_uncached));
            next.insert("last_step_cache_read_tokens".to_string(), json!(l_cr));
            next.insert("last_step_cache_write_tokens".to_string(), json!(l_cw));
            if let Some(lpct) = compute_cache_hit_pct(l_in, l_cr, l_cw) {
                next.insert("last_turn_cache_hit_pct".to_string(), json!(lpct));
                next.insert("last_step_cache_hit_pct".to_string(), json!(lpct));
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

impl SupervisorManager {
    pub(super) fn serialize_session(rec: &SupervisorSessionRow, live_opt: Option<&LiveSession>, live_state: Option<&LiveSessionState>) -> Value {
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

        let queued_count = live_state.map(|st| st.prompt_queue.len()).unwrap_or(0);
        let queue_rev = live_state.map(|st| st.queue_rev).unwrap_or(0);
        let queued_prompts = live_state
            .map(|st| Self::serialize_queued_prompts(&st.prompt_queue))
            .unwrap_or_default();
        let native_compact_supported = live_state
            .map(|st| {
                st.native_slash_commands
                    .iter()
                    .any(|c| c.eq_ignore_ascii_case("compact"))
            })
            .unwrap_or(false);
        let compacting = live_state.map(|st| st.native_compacting).unwrap_or(false);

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
            "queued_count": queued_count,
            "queued_prompts": queued_prompts,
            "queue_rev": queue_rev,
            "native_compact_supported": native_compact_supported,
            "compacting": compacting,
            "_engine": "rust-native",
        })
    }

    pub(super) fn serialize_queued_prompts(queue: &VecDeque<QueuedPrompt>) -> Vec<Value> {
        queue
            .iter()
            .map(|q| {
                json!({
                    "id": q.id,
                    "text": q.text,
                    "preview": q.text.chars().take(160).collect::<String>(),
                    "attachments_count": q.attachments.len(),
                    "queued_at": q.queued_at,
                })
            })
            .collect()
    }

    pub(super) fn publish_global_status(&self, rec: &SupervisorSessionRow) {
        let _ = self.global_events_tx.send(json!({
            "type": "supervisor_updated",
            "session_id": rec.session_id,
            "run_id": rec.run_id,
            "scope_kind": rec.scope_kind,
            "status": rec.status,
            "title": rec.title,
            "source": "rust-native",
        }));
    }

    pub(super) fn publish_inbox_updated(&self, reason: &str, session_id: &str) {
        let _ = self.global_events_tx.send(json!({
            "type": "inbox_updated",
            "reason": reason,
            "session_id": session_id,
            "source": "rust-native",
        }));
    }

    pub(super) fn persist_and_emit(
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

    pub(super) fn flush_thought_buf(&self, live: &LiveSession, st: &mut LiveSessionState) {
        let started_at = st.thought_started_at.take();
        if st.thought_buf.trim().is_empty() {
            st.thought_buf.clear();
            return;
        }
        let text = std::mem::take(&mut st.thought_buf);
        if let Some(snip) = extract_recent_rationale_snippet(&text) {
            st.last_turn_rationale = Some(snip);
        }
        let payload = if let Some(ts) = started_at {
            json!({ "text": text, "started_at": ts })
        } else {
            json!({ "text": text })
        };
        self.persist_and_emit(live, &st.record, "assistant_thought", payload);
    }

    pub(super) fn flush_message_buf(&self, live: &LiveSession, st: &mut LiveSessionState) {
        if st.msg_buf.trim().is_empty() {
            st.msg_buf.clear();
            return;
        }
        let text = std::mem::take(&mut st.msg_buf);
        if let Some(snip) = extract_recent_rationale_snippet(&text) {
            st.last_turn_rationale = Some(snip);
        }
        if st.last_assistant_reply.chars().count() < 420 {
            if !st.last_assistant_reply.is_empty() {
                st.last_assistant_reply.push('\n');
            }
            st.last_assistant_reply.push_str(&truncate_clean(&text, 420));
        }
        let patches = extract_param_patches(&text);
        let payload = if patches.is_empty() {
            json!({ "text": text })
        } else {
            json!({ "text": text, "suggested_patches": patches })
        };
        self.persist_and_emit(live, &st.record, "assistant_message", payload);
    }

    pub(super) fn flush_buffers(&self, live: &LiveSession, st: &mut LiveSessionState) {
        self.flush_thought_buf(live, st);
        self.flush_message_buf(live, st);
    }

    pub(super) async fn resolve_session_for_acp(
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

    fn handle_acp_step_wake_bg_tasks(&self, live: &Arc<LiveSession>, st: &LiveSessionState) {
        let Some(bg) = self.bg_tasks.get() else {
            return;
        };
        for rec in bg.complete_wake_tasks_for_session(&st.record.session_id) {
            let _ = live.stream_tx.send(json!({
                "type": "bg_task_update",
                "task": rec,
            }));
        }
        for tc in st.tool_calls.values() {
            let tc_status = tc.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(tc_status, "in_progress" | "running") {
                continue;
            }
            let tc_id = tc.get("tool_call_id").and_then(|v| v.as_str()).unwrap_or("");
            if tc_id.is_empty() {
                continue;
            }
            if let Some(task_rec) = bg.promote_inflight_acp_tool(
                &st.record.session_id,
                st.record.project_id.as_deref(),
                st.record.cwd.as_deref(),
                tc_id,
                tc.get("title").and_then(|v| v.as_str()).unwrap_or("tool"),
                tc.get("kind").and_then(|v| v.as_str()).unwrap_or("other"),
                tc.get("raw_input").unwrap_or(&Value::Null),
                tc_status,
            ) {
                let _ = live.stream_tx.send(json!({
                    "type": "bg_task_update",
                    "task": task_rec,
                }));
            }
        }
    }

    pub(super) async fn handle_pooled_notification(
        &self,
        conn: Arc<PooledConnection>,
        method: String,
        params: Value,
    ) {
        if method != "session/update" {
            return;
        }
        if let Some(acp_sid) = params.get("sessionId").and_then(|v| v.as_str()) {
            let collector = conn.ephemeral_collectors.lock().await.get(acp_sid).cloned();
            if let Some(buf) = collector {
                if let Some(update) = params.get("update").filter(|u| u.is_object()) {
                    if update.get("sessionUpdate").and_then(|v| v.as_str()) == Some("agent_message_chunk") {
                        let txt = extract_chunk_text(update);
                        if !txt.is_empty() {
                            buf.lock().await.push_str(&txt);
                        }
                    }
                }
                return;
            }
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
        if st.internal_capture_active {
            match utype {
                "agent_message_chunk" => {
                    let text = extract_chunk_text(update);
                    if !text.is_empty() {
                        st.last_activity = Instant::now();
                        let remaining = super::INTERNAL_CAPTURE_MAX_BYTES
                            .saturating_sub(st.internal_capture_buf.len());
                        if remaining > 0 {
                            if text.len() <= remaining {
                                st.internal_capture_buf.push_str(&text);
                            } else {
                                let clipped: String = text
                                    .char_indices()
                                    .take_while(|(i, ch)| i + ch.len_utf8() <= remaining)
                                    .map(|(_, ch)| ch)
                                    .collect();
                                st.internal_capture_buf.push_str(&clipped);
                            }
                        }
                    }
                    return;
                }
                "agent_thought_chunk" | "tool_call" | "tool_call_update" | "plan" => {
                    st.last_activity = Instant::now();
                    return;
                }
                _ => {}
            }
        }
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
                "agent_thought_chunk" | "agent_message_chunk" | "tool_call" | "tool_call_update" | "plan"
            )
        {
            return;
        }
        match utype {
            "agent_thought_chunk" => {
                let text = extract_chunk_text(update);
                if !text.is_empty() {
                    self.handle_acp_step_wake_bg_tasks(&live, &st);
                    let now = Instant::now();
                    st.last_activity = now;
                    st.speed_meter.record_chunk_at(&text, true, now);
                    if !st.msg_buf.is_empty() {
                        self.flush_message_buf(&live, &mut st);
                    }
                    if st.thought_buf.is_empty() && st.thought_started_at.is_none() {
                        st.thought_started_at = Some(now_iso_utc());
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
                    self.handle_acp_step_wake_bg_tasks(&live, &st);
                    let now = Instant::now();
                    st.last_activity = now;
                    st.speed_meter.record_chunk_at(&text, false, now);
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
                let tc_status = update.get("status").and_then(|v| v.as_str()).unwrap_or("in_progress");
                let now = Instant::now();
                st.speed_meter.on_tool_start_at(&tc_id, tc_status, now);
                let payload = json!({
                    "tool_call_id": tc_id,
                    "title": update.get("title").and_then(|v| v.as_str()).unwrap_or("tool"),
                    "kind": update.get("kind").and_then(|v| v.as_str()).unwrap_or("other"),
                    "raw_input": update.get("rawInput").cloned().unwrap_or(Value::Null),
                    "status": tc_status,
                });
                st.last_activity = now;
                if st.tool_calls.len() >= 120 {
                    st.tool_calls.retain(|_, v| {
                        v.get("status").and_then(|s| s.as_str()) == Some("in_progress")
                    });
                }
                st.tool_calls.insert(tc_id.clone(), payload.clone());
                self.persist_and_emit(&live, &st.record, "tool_call", payload.clone());
                if st.record.scope_kind == "bot" || st.record.session_id.starts_with("sub_") {
                    self.publish_delegation_updated(
                        None,
                        Some(&st.record.session_id),
                        None,
                        Some("running"),
                        payload.get("title").and_then(|v| v.as_str()),
                    );
                }
                if let Some(bg) = self.bg_tasks.get() {
                    if let Some(task_rec) = bg.upsert_acp_tool_task(
                        &st.record.session_id,
                        st.record.project_id.as_deref(),
                        st.record.cwd.as_deref(),
                        &tc_id,
                        payload.get("title").and_then(|v| v.as_str()).unwrap_or("tool"),
                        payload.get("kind").and_then(|v| v.as_str()).unwrap_or("other"),
                        payload.get("raw_input").unwrap_or(&Value::Null),
                        payload.get("status").and_then(|v| v.as_str()).unwrap_or("in_progress"),
                        "",
                    ) {
                        let _ = live.stream_tx.send(json!({
                            "type": "bg_task_update",
                            "task": task_rec,
                        }));
                    }
                }
            }
            "tool_call_update" => {
                let now = Instant::now();
                st.last_activity = now;
                let tc_id = update
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let next_status = update.get("status").and_then(|v| v.as_str()).unwrap_or("completed");
                st.speed_meter.on_tool_update_at(&tc_id, next_status, now);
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
                self.persist_and_emit(&live, &st.record, "tool_call_update", payload.clone());
                if st.record.scope_kind == "bot" || st.record.session_id.starts_with("sub_") {
                    self.publish_delegation_updated(
                        None,
                        Some(&st.record.session_id),
                        None,
                        Some("running"),
                        payload.get("title").and_then(|v| v.as_str()),
                    );
                }
                if let Some(bg) = self.bg_tasks.get() {
                    if let Some(task_rec) = bg.upsert_acp_tool_task(
                        &st.record.session_id,
                        st.record.project_id.as_deref(),
                        st.record.cwd.as_deref(),
                        &tc_id,
                        payload.get("title").and_then(|v| v.as_str()).unwrap_or("tool"),
                        payload.get("kind").and_then(|v| v.as_str()).unwrap_or("other"),
                        payload.get("raw_input").unwrap_or(&Value::Null),
                        payload.get("status").and_then(|v| v.as_str()).unwrap_or("completed"),
                        &result_text,
                    ) {
                        let _ = live.stream_tx.send(json!({
                            "type": "bg_task_update",
                            "task": task_rec,
                        }));
                    }
                }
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
            "available_commands_update" => {
                if let Some(cmds) = update
                    .get("availableCommands")
                    .or_else(|| update.get("available_commands"))
                    .and_then(|v| v.as_array())
                {
                    let mut names: Vec<String> = Vec::new();
                    for item in cmds {
                        if let Some(name) = item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().trim_start_matches('/').to_string())
                            .filter(|s| !s.is_empty())
                        {
                            if !names.iter().any(|n| n.eq_ignore_ascii_case(&name)) {
                                names.push(name);
                            }
                        }
                    }
                    let native_compact = names.iter().any(|c| c.eq_ignore_ascii_case("compact"));
                    st.native_slash_commands = names.clone();
                    let _ = live.stream_tx.send(json!({
                        "type": "session_capabilities",
                        "native_compact_supported": native_compact,
                        "native_slash_commands": names,
                    }));
                }
            }
            "compaction_summary_chunk" => {
                if let Some(chunk) = update
                    .get("content")
                    .and_then(|c| c.get("text").and_then(|t| t.as_str()).or_else(|| c.as_str()))
                    .or_else(|| update.get("text").and_then(|t| t.as_str()))
                    .or_else(|| update.get("delta").and_then(|t| t.as_str()))
                {
                    if st.compaction_summary_buf.len() < 8192 {
                        st.compaction_summary_buf.push_str(chunk);
                    }
                }
            }
            "compaction_update" => {
                let status_str = update
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                let before_tok = extract_u64_keys(
                    update.as_object().unwrap_or(&serde_json::Map::new()),
                    &["beforeTokens", "before_tokens", "beforeTokenCount", "before_token_count"],
                );
                let after_tok = extract_u64_keys(
                    update.as_object().unwrap_or(&serde_json::Map::new()),
                    &["afterTokens", "after_tokens", "afterTokenCount", "after_token_count"],
                );
                if matches!(status_str.as_str(), "started" | "in_progress" | "running" | "compacting") {
                    st.native_compacting = true;
                    st.compaction_summary_buf.clear();
                    st.compaction_before_tokens = before_tok
                        .or_else(|| effective_context_used(&st.record.usage).map(|(u, _)| u));
                    let _ = live.stream_tx.send(json!({
                        "type": "compaction_state",
                        "status": "in_progress",
                        "before_tokens": st.compaction_before_tokens,
                    }));
                } else if status_str == "completed" {
                    st.native_compacting = false;
                    st.pending_explicit_native_compact = None;
                    let before_val = before_tok
                        .or_else(|| st.compaction_before_tokens.take())
                        .or_else(|| effective_context_used(&st.record.usage).map(|(u, _)| u));
                    let summary_raw = update
                        .get("summary")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| std::mem::take(&mut st.compaction_summary_buf).trim().to_string());
                    let summary_preview: String = summary_raw.chars().take(480).collect();
                    let handoff_summary_full: Option<String> = if summary_raw.is_empty() {
                        None
                    } else {
                        Some(summary_raw.chars().take(6000).collect())
                    };

                    let mut next = st.record.usage.as_object().cloned().unwrap_or_default();
                    if let Some(after) = after_tok {
                        next.insert("used".to_string(), json!(after));
                    } else {
                        next.remove("used");
                    }
                    next.remove("last_step_input_tokens");
                    next.remove("last_turn_input_tokens");
                    next.insert("compacted".to_string(), json!(true));
                    let prev_cnt = next
                        .get("compaction_count")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    next.insert("compaction_count".to_string(), json!(prev_cnt + 1));
                    if let Some(b) = before_val {
                        next.insert("last_compacted_before_tokens".to_string(), json!(b));
                    }
                    if let Some(a) = after_tok {
                        next.insert("last_compacted_after_tokens".to_string(), json!(a));
                    } else {
                        next.remove("last_compacted_after_tokens");
                    }
                    next.insert("last_compacted_source".to_string(), json!("native_acp"));
                    st.record.usage = Value::Object(next);
                    st.last_context_peak_tokens = after_tok.unwrap_or(0);
                    st.prev_turn_usage_snapshot = None;
                    let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                    let _ = live.stream_tx.send(json!({
                        "type": "usage",
                        "usage": st.record.usage,
                    }));
                    let _ = live.stream_tx.send(json!({
                        "type": "compaction_state",
                        "status": "completed",
                        "before_tokens": before_val,
                        "after_tokens": after_tok,
                    }));
                    self.persist_and_emit(
                        &live,
                        &st.record,
                        "native_compacted",
                        json!({
                            "source": "native_acp",
                            "before_tokens": before_val,
                            "after_tokens": after_tok,
                            "summary": summary_preview,
                            "handoff_summary": handoff_summary_full,
                        }),
                    );
                } else if matches!(status_str.as_str(), "failed" | "error" | "cancelled") {
                    st.native_compacting = false;
                    st.pending_explicit_native_compact = None;
                    st.compaction_summary_buf.clear();
                    st.compaction_before_tokens = None;
                    let _ = live.stream_tx.send(json!({
                        "type": "compaction_state",
                        "status": "failed",
                    }));
                }
            }
            "usage_update" => {
                let mut next = st.record.usage.as_object().cloned().unwrap_or_default();
                let mut changed = merge_acp_usage_with_step_delta(
                    &mut next,
                    update,
                    false,
                    &mut st.prev_turn_usage_snapshot,
                );
                if let Some(nested) = update.get("usage") {
                    changed |= merge_acp_usage_with_step_delta(
                        &mut next,
                        nested,
                        false,
                        &mut st.prev_turn_usage_snapshot,
                    );
                }
                if let Some(turn_usage) = update
                    .get("_meta")
                    .and_then(|m| m.get("antigravity"))
                    .and_then(|a| a.get("turnUsage"))
                    .filter(|v| v.is_object())
                {
                    changed |= merge_acp_usage_with_step_delta(
                        &mut next,
                        turn_usage,
                        false,
                        &mut st.prev_turn_usage_snapshot,
                    );
                }
                changed |= enrich_dsh_projcache_usage(
                    &mut next,
                    &st.record.provider_id,
                    st.record.acp_session_id.as_deref(),
                );
                if changed {
                    let silent_drop = reconcile_post_usage_compaction(&mut next, &mut st);
                    st.record.usage = Value::Object(next);
                    let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                    let _ = live.stream_tx.send(json!({
                        "type": "usage",
                        "usage": st.record.usage,
                    }));
                    if let Some((before_val, after_val)) = silent_drop {
                        self.persist_and_emit(
                            &live,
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
            }
            "plan" => {
                let raw_list = update
                    .get("entries")
                    .or_else(|| update.get("steps"))
                    .or_else(|| update.get("todos"))
                    .and_then(|v| v.as_array());
                let focus = update
                    .get("focus")
                    .or_else(|| update.get("currentTask"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(arr) = raw_list {
                    let mut norm_entries: Vec<Value> = Vec::with_capacity(arr.len());
                    for item in arr.iter().take(24) {
                        let title = item
                            .get("content")
                            .or_else(|| item.get("title"))
                            .or_else(|| item.get("step"))
                            .or_else(|| item.get("text"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .unwrap_or("");
                        if title.is_empty() {
                            continue;
                        }
                        let raw_st = item
                            .get("status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("pending")
                            .trim()
                            .to_ascii_lowercase();
                        let status = match raw_st.as_str() {
                            "completed" | "done" | "succeeded" => "completed",
                            "in_progress" | "running" | "active" | "working" => "in_progress",
                            "failed" | "error" => "failed",
                            "skipped" | "cancelled" | "canceled" => "skipped",
                            _ => "pending",
                        };
                        norm_entries.push(json!({
                            "content": title,
                            "status": status,
                            "priority": item.get("priority").and_then(|v| v.as_str()).unwrap_or("medium"),
                        }));
                    }
                    if !norm_entries.is_empty() || focus.is_some() {
                        st.last_activity = Instant::now();
                        if !st.thought_buf.is_empty() {
                            self.flush_thought_buf(&live, &mut st);
                        }
                        self.persist_and_emit(
                            &live,
                            &st.record,
                            "plan_update",
                            json!({
                                "entries": norm_entries,
                                "focus": focus,
                            }),
                        );
                    }
                }
            }
            "session_info_update" => {
                if !st.title_manually_set {
                    if let Some(raw_title) = update.get("title").and_then(|v| v.as_str()) {
                        if let Some(clean) = sanitize_generated_title(raw_title) {
                            st.record.title = clean.clone();
                            st.title_ai_generated = true;
                            let _ = store::save_supervisor_session(&self.data_dir, &mut st.record);
                            let _ = live.stream_tx.send(json!({
                                "type": "title",
                                "title": clean,
                            }));
                            self.publish_global_status(&st.record);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    pub(super) async fn handle_pooled_request(
        &self,
        conn: Arc<PooledConnection>,
        method: String,
        params: Value,
    ) -> Result<Value, String> {
        let Some((sup_sid, live)) = self.resolve_session_for_acp(&conn, &params).await else {
            return Ok(json!({ "outcome": { "outcome": "cancelled" } }));
        };

        // Fail-closed during internal silent handoff summarization: never prompt the user
        // or allow side-effecting tool execution while distilling context.
        if live.state.lock().await.internal_capture_active {
            if method == "session/request_permission" {
                return Ok(json!({ "outcome": { "outcome": "cancelled" } }));
            }
            if matches!(
                method.as_str(),
                "fs/write_text_file" | "terminal/create" | "terminal/kill"
            ) {
                return Err(
                    "Tool execution is disabled during internal context handoff summarization"
                        .to_string(),
                );
            }
        }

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

                let (tool_title, raw_kind, raw_input, policy, supervision_mode, session_cwd) = {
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
                    (
                        title,
                        kind,
                        ri,
                        st.record.permission_policy.clone(),
                        st.record.supervision_mode.clone(),
                        cwd,
                    )
                };

                let tool_kind = infer_effective_tool_kind(&raw_kind, &tool_title);
                let perm_key = permission_approval_key(&tool_kind, &tool_title);

                // 0a. Hard fail-closed read-only gate for `triage` sessions (runs before hooks,
                // session_allow_always, and policy auto-approval so write/exec tools can never pass
                // or stall background sub-agents waiting for human approval).
                let is_safe_wf_read_hint = normalize_wf_tool_name(&tool_title)
                    .map(|t| SAFE_WF_READ_TOOLS.contains(&t))
                    .unwrap_or(false);
                if supervision_mode.eq_ignore_ascii_case("triage")
                    && !is_triage_readonly_tool_allowed(&tool_title, &tool_kind, is_safe_wf_read_hint)
                {
                    let req_id =
                        format!("perm_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
                    let reject_id = options.iter().find_map(|o| {
                        let k = o.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        if k == "reject_once" || k == "reject_always" {
                            o.get("optionId").and_then(|v| v.as_str()).map(String::from)
                        } else {
                            None
                        }
                    });
                    let (outcome_val, decision_lbl) = match reject_id {
                        Some(oid) => (
                            json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
                            oid,
                        ),
                        None => (
                            json!({ "outcome": { "outcome": "cancelled" } }),
                            "cancelled".to_string(),
                        ),
                    };
                    let reason = format!(
                        "只读 triage 模式硬约束：已拦截非只读工具调用 `{}` (kind={})",
                        tool_title, tool_kind
                    );
                    let st = live.state.lock().await;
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
                            "actor": "triage_readonly_guard",
                            "auto_approved": false,
                            "reason": reason,
                        }),
                    );
                    return Ok(outcome_val);
                }

                // 0. Deterministic PreToolUse Hook gate (hard block before auto-approve)
                let session_project_id = live.state.lock().await.record.project_id.clone();
                if let Some(hook_blk) = crate::hooks::evaluate_pre_tool_hooks(
                    &self.data_dir,
                    session_project_id.as_deref(),
                    &tool_title,
                    &tool_kind,
                    &raw_input,
                ) {
                    let st = live.state.lock().await;
                    let reject_id = options.iter().find_map(|o| {
                        let k = o.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        if k == "reject_once" || k == "reject_always" {
                            o.get("optionId").and_then(|v| v.as_str()).map(String::from)
                        } else {
                            None
                        }
                    });
                    self.persist_and_emit(
                        &live,
                        &st.record,
                        "hook_blocked",
                        json!({
                            "hook_id": hook_blk.hook_id,
                            "hook_name": hook_blk.hook_name,
                            "tool_title": tool_title,
                            "tool_kind": tool_kind,
                            "reason": hook_blk.reason,
                        }),
                    );
                    return match reject_id {
                        Some(oid) => Ok(json!({ "outcome": { "outcome": "selected", "optionId": oid } })),
                        None => Ok(json!({ "outcome": { "outcome": "cancelled" } })),
                    };
                }

                let (is_safe_wf_read, privacy_warning) = assess_permission_privacy_for_policy(
                    &tool_title,
                    &raw_input,
                    &session_cwd,
                    &policy,
                );
                if let Some(ref warn) = privacy_warning {
                    crate::privacy::record_privacy_block(
                        &self.data_dir,
                        "权限审批",
                        "敏感操作拦截",
                        &format!("{} — {}", tool_title, warn),
                    );
                }
                let daemon_warning = if privacy_warning.is_none() {
                    assess_background_daemon_confirm_warning(&tool_title, &tool_kind, &raw_input)
                } else {
                    None
                };
                let effective_warning = privacy_warning.or(daemon_warning);

                let find_allow_opt = || select_allow_option_id(&options);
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
                    if effective_warning.is_none() && st.session_allow_always.contains(&perm_key) {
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
                        effective_warning.as_deref(),
                    ) {
                        find_allow_opt().map(|oid| {
                            (
                                actor,
                                json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
                                oid,
                            )
                        })
                    } else if effective_warning.is_none()
                        && st.record.scope_kind == "bot"
                        && matches!(policy.as_str(), "auto_safe_all" | "auto_workspace_edit")
                        && normalize_wf_tool_name(&tool_title) == Some("orlo_board_post")
                    {
                        find_allow_opt().map(|oid| {
                            (
                                "policy_auto_safe_all",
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
                                "privacy_warning": effective_warning,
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

                let tc_content = extract_tool_call_content_text(&tc_param);
                live.state
                    .lock()
                    .await
                    .speed_meter
                    .on_permission_start_at(Instant::now());
                let res = self
                    .wait_for_human_permission(
                        &live,
                        &sup_sid,
                        tc_id,
                        tool_title,
                        tool_kind,
                        raw_input,
                        options,
                        effective_warning,
                        tc_content,
                    )
                    .await;
                live.state
                    .lock()
                    .await
                    .speed_meter
                    .on_permission_end_at(Instant::now());
                Ok(res)
            }
            "fs/read_text_file" => {
                let raw_path = params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing path".to_string())?;
                let (cwd, run_id, step_id) = {
                    let st = live.state.lock().await;
                    (
                        st.record
                            .worktree_path
                            .clone()
                            .or_else(|| st.record.cwd.clone())
                            .unwrap_or_else(|| self.data_dir.to_string_lossy().to_string()),
                        st.record.run_id.clone(),
                        st.record.step_id.clone(),
                    )
                };
                let target = self.resolve_sandboxed_path_for_session(
                    &cwd,
                    run_id.as_deref(),
                    step_id.as_deref(),
                    false,
                    raw_path,
                )?;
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
                let gate = PrivacyGate::from_data_dir(&self.data_dir).with_source("文件读取");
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
                let (cwd, mode, policy, run_id, step_id) = {
                    let st = live.state.lock().await;
                    (
                        st.record
                            .worktree_path
                            .clone()
                            .or_else(|| st.record.cwd.clone())
                            .unwrap_or_else(|| self.data_dir.to_string_lossy().to_string()),
                        st.record.supervision_mode.clone(),
                        st.record.permission_policy.clone(),
                        st.record.run_id.clone(),
                        st.record.step_id.clone(),
                    )
                };
                if mode == "triage" {
                    return Err("Write operations are disabled in triage mode".to_string());
                }
                let target = self.resolve_sandboxed_path_for_session(
                    &cwd,
                    run_id.as_deref(),
                    step_id.as_deref(),
                    true,
                    raw_path,
                )?;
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

    pub(super) async fn handle_pooled_exit(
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
                let had_perms = !st.pending_permissions.is_empty();
                for (_, mut perm) in st.pending_permissions.drain() {
                    if let Some(tx) = perm.tx.take() {
                        let _ = tx.send(json!({ "outcome": { "outcome": "cancelled" } }));
                    }
                }
                if had_perms {
                    self.publish_inbox_updated("process_exited", &st.record.session_id);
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
}
